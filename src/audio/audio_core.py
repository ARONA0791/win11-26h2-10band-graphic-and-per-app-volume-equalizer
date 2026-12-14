#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
VolumeForge AudioCore
=====================
Windows Core Audio (WASAPI) 后端内核。纯标准库（ctypes）实现 COM 互操作，
无需编译、无需第三方依赖。

以「行分隔 JSON」常驻进程方式工作：
    stdin  : 每行一条 JSON 指令
    stdout : 每行一条 JSON 结果

指令：
    {"cmd":"snapshot"}                             完整状态快照
    {"cmd":"peaks"}                                仅音量峰值（低开销，用于电平动画）
    {"cmd":"setMaster","value":0.42}
    {"cmd":"setMasterMute","value":true}
    {"cmd":"setSession","id":"chrome","value":0.3}
    {"cmd":"setSessionMute","id":"chrome","value":false}
    {"cmd":"setDefault","deviceId":"{0.0.0.00000000}.{...}"}
    {"cmd":"apoStatus"}
    {"cmd":"applyEq","bands":[...],"preamp":-3.0}
    {"cmd":"exportEq","path":"D:/eq.txt","bands":[...],"preamp":-3.0}
    {"cmd":"openSoundSettings"}
    {"cmd":"ping"}

命令行：
    audio_core.py --selftest      自检并打印诊断
    audio_core.py --oneshot '<json>'
"""

import ctypes
import json
import os
import sys
import uuid
import zlib
import struct
import subprocess
from ctypes import (
    POINTER, Structure, byref, c_void_p, c_uint32, c_uint16, c_ubyte, c_int,
    c_float, c_long, c_ulong, c_wchar_p, c_char_p, CFUNCTYPE, WINFUNCTYPE,
    sizeof, cast, pointer, addressof, create_string_buffer,
)

if sys.platform != "win32":
    raise SystemExit("Windows only")

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
ole32 = ctypes.WinDLL("ole32", use_last_error=True)
user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)

HRESULT = c_long

# ----------------------------------------------------------------------------
# GUID / 结构体
# ----------------------------------------------------------------------------


class GUID(Structure):
    _fields_ = [
        ("Data1", c_uint32),
        ("Data2", c_uint16),
        ("Data3", c_uint16),
        ("Data4", c_ubyte * 8),
    ]

    def __str__(self):
        d4 = "".join("%02x" % b for b in self.Data4)
        return "{%08x-%04x-%04x-%s-%s}" % (
            self.Data1, self.Data2, self.Data3, d4[:4], d4[4:])

    def __repr__(self):
        return "GUID" + str(self)


def guid(text):
    u = uuid.UUID(text)
    g = GUID()
    g.Data1, g.Data2, g.Data3 = u.time_low, u.time_mid, u.time_hi_version
    raw = u.bytes
    for i in range(8):
        g.Data4[i] = raw[8 + i]
    return g


class PROPERTYKEY(Structure):
    _fields_ = [("fmtid", GUID), ("pid", c_uint32)]


class PROPVARIANT(Structure):
    _fields_ = [
        ("vt", c_uint16),
        ("r1", c_uint16),
        ("r2", c_uint16),
        ("r3", c_uint16),
        ("data", c_ubyte * 16),
    ]


class BITMAPINFOHEADER(Structure):
    _fields_ = [
        ("biSize", c_uint32), ("biWidth", c_long), ("biHeight", c_long),
        ("biPlanes", c_uint16), ("biBitCount", c_uint16),
        ("biCompression", c_uint32), ("biSizeImage", c_uint32),
        ("biXPelsPerMeter", c_long), ("biYPelsPerMeter", c_long),
        ("biClrUsed", c_uint32), ("biClrImportant", c_uint32),
    ]



# ----------------------------------------------------------------------------
# COM 虚表索引（前 3 个槽位固定为 QueryInterface / AddRef / Release）
# ----------------------------------------------------------------------------
VT_QI = 0
VT_RELEASE = 2

# IMMDeviceEnumerator
ENUM_ENDPOINTS, ENUM_DEFAULT, ENUM_GETDEVICE = 3, 4, 5
# IMMDevice
DEV_ACTIVATE, DEV_OPENSTORE, DEV_GETID, DEV_GETSTATE = 3, 4, 5, 6
# IPropertyStore
PS_GETVALUE = 5
# IAudioEndpointVolume
EPV_SETSCALAR, EPV_GETSCALAR, EPV_SETMUTE, EPV_GETMUTE = 7, 9, 14, 15
# IAudioSessionManager2
SM_GETENUM = 5
# IAudioSessionEnumerator
SE_GETCOUNT, SE_GETSESSION = 3, 4
# IAudioSessionControl / Control2
SC_GETSTATE, SC_GETNAME, SC_GETICONPATH = 3, 4, 6
SC2_GETINSTANCEID, SC2_GETPID, SC2_ISSYSTEMSOUNDS = 13, 14, 15
# ISimpleAudioVolume
SAV_SETVOLUME, SAV_GETVOLUME, SAV_SETMUTE, SAV_GETMUTE = 3, 4, 5, 6
# IAudioMeterInformation
AMI_GETPEAK = 3
# IPolicyConfig
PC_SETDEFAULT = 13

IID = {
    "IMMDeviceEnumerator": "A95664D2-9614-4F35-A746-DE8DB63617E6",
    "IMMDevice": "D666063F-1587-4E43-81F1-B948E807363F",
    "IMMDeviceCollection": "0BD7A1BE-7A1A-44DB-8397-CC5392387B5E",
    "IPropertyStore": "886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99",
    "IAudioEndpointVolume": "5CDF2C82-841E-4546-9722-0CF74078229A",
    "IAudioSessionManager2": "77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F",
    "IAudioSessionEnumerator": "E2F5BB11-0570-40CA-ACDD-3AA01277DEE8",
    "IAudioSessionControl": "F4B1A599-7266-4319-A8CA-E70ACB11E8CD",
    "IAudioSessionControl2": "BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D",
    "ISimpleAudioVolume": "87CE5498-68D6-44E5-9215-6DA47EF883D8",
    "IAudioMeterInformation": "C02216F6-8C67-4B5B-9D00-D008E73E0064",
    "IPolicyConfig": "870AF99C-171D-4F9E-AF0D-E63DF40C2BC9",
}

CLSID_MMDeviceEnumerator = "BCDE0395-E52F-467C-8E3D-C4579291692E"
CLSID_CPolicyConfig = "870AF99C-171D-4F9E-AF0D-E63DF40C2BC9"
CLSID_CPolicyConfigVista = "294935CE-F637-4E7C-A41B-AB255460B862"
IID_IPolicyConfigVista = "568B9108-44BF-40B4-9006-86AFE5B5A620"

CLSCTX_ALL = 23
STGM_READ = 0
DEVICE_STATE_ACTIVE = 0x01
VT_LPWSTR = 31

PKEY_Device_FriendlyName = PROPERTYKEY(guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), 14)
PKEY_AudioEndpoint_FormFactor = PROPERTYKEY(guid("1DA5D803-D492-4EDD-8C23-E0C0FFEE7F0E"), 0)

NULL_GUID = GUID()

# ----------------------------------------------------------------------------
# COM 底层
# ----------------------------------------------------------------------------

_ole32_CoInitializeEx = ole32.CoInitializeEx
_ole32_CoInitializeEx.argtypes = [c_void_p, c_ulong]
_ole32_CoInitializeEx.restype = HRESULT

_ole32_CoCreateInstance = ole32.CoCreateInstance
_ole32_CoCreateInstance.argtypes = [POINTER(GUID), c_void_p, c_ulong,
                                    POINTER(GUID), POINTER(c_void_p)]
_ole32_CoCreateInstance.restype = HRESULT

_ole32_CoTaskMemFree = ole32.CoTaskMemFree
_ole32_CoTaskMemFree.argtypes = [c_void_p]
_ole32_CoTaskMemFree.restype = None

ole32.CoUninitialize.argtypes = []
ole32.CoUninitialize.restype = None


class ComError(Exception):
    pass


def vcall(ptr, index, restype, argtypes, *args):
    """通过虚表索引调用 COM 方法（ptr 为接口指针）。"""
    if not ptr:
        raise ComError("null interface")
    vtable = cast(ptr, POINTER(c_void_p))[0]
    if not vtable:
        raise ComError("null vtable")
    entries = cast(vtable, POINTER(c_void_p))
    fn_addr = entries[index]
    if not fn_addr:
        raise ComError("null vtable entry %d" % index)
    proto = WINFUNCTYPE(restype, c_void_p, *argtypes)
    fn = proto(fn_addr)
    return fn(ptr, *args)


def com_release(ptr):
    if not ptr:
        return
    try:
        vcall(ptr, VT_RELEASE, c_ulong, [])
    except Exception:
        pass


def co_init():
    hr = _ole32_CoInitializeEx(None, 0)  # COINIT_MULTITHREADED
    return hr in (0, 1)  # S_OK / S_FALSE


def create_instance(clsid, iid):
    out = c_void_p()
    clsid_g = guid(clsid)
    iid_g = guid(iid)
    hr = _ole32_CoCreateInstance(byref(clsid_g), None, CLSCTX_ALL,
                                 byref(iid_g), byref(out))
    if hr != 0 or not out:
        raise ComError("CoCreateInstance failed 0x%08X" % (hr & 0xFFFFFFFF))
    return out


def query_interface(ptr, iid_name):
    iid_g = guid(IID[iid_name])
    out = c_void_p()
    hr = vcall(ptr, VT_QI, HRESULT, [POINTER(GUID), POINTER(c_void_p)],
               byref(iid_g), byref(out))
    if hr != 0 or not out:
        return None
    return out


def read_wstr(ptr):
    if not ptr:
        return None
    try:
        return c_wchar_p(ptr).value
    finally:
        _ole32_CoTaskMemFree(c_void_p(ptr))


def free_wstr(ptr):
    if ptr:
        _ole32_CoTaskMemFree(c_void_p(ptr))


# ----------------------------------------------------------------------------
# 设备 / 会话
# ----------------------------------------------------------------------------


def device_enumerator():
    return create_instance(CLSID_MMDeviceEnumerator, IID["IMMDeviceEnumerator"])


def default_device(enum_ptr):
    out = c_void_p()
    hr = vcall(enum_ptr, ENUM_DEFAULT, HRESULT, [c_int, c_int, POINTER(c_void_p)],
               0, 0, byref(out))  # eRender, eConsole
    if hr != 0:
        return None
    return out


def endpoint_volume(dev_ptr):
    iid_g = guid(IID["IAudioEndpointVolume"])
    out = c_void_p()
    hr = vcall(dev_ptr, DEV_ACTIVATE, HRESULT, [POINTER(GUID), c_int, c_void_p, POINTER(c_void_p)],
               byref(iid_g), CLSCTX_ALL, None, byref(out))
    if hr != 0:
        return None
    return out


def session_manager(dev_ptr):
    iid_g = guid(IID["IAudioSessionManager2"])
    out = c_void_p()
    hr = vcall(dev_ptr, DEV_ACTIVATE, HRESULT, [POINTER(GUID), c_int, c_void_p, POINTER(c_void_p)],
               byref(iid_g), CLSCTX_ALL, None, byref(out))
    if hr != 0:
        return None
    return out


def device_id(dev_ptr):
    out = c_wchar_p()
    hr = vcall(dev_ptr, DEV_GETID, HRESULT, [POINTER(c_wchar_p)], byref(out))
    if hr != 0:
        return None
    return read_wstr(cast(out, c_void_p).value)


def device_friendly_name(dev_ptr):
    store = c_void_p()
    hr = vcall(dev_ptr, DEV_OPENSTORE, HRESULT, [c_int, POINTER(c_void_p)], STGM_READ, byref(store))
    if hr != 0 or not store:
        return None
    try:
        pv = PROPVARIANT()
        hr = vcall(store, PS_GETVALUE, HRESULT, [POINTER(PROPERTYKEY), POINTER(PROPVARIANT)],
                   byref(PKEY_Device_FriendlyName), byref(pv))
        if hr != 0 or pv.vt != VT_LPWSTR:
            return None
        addr = struct.unpack("<Q", bytes(pv.data[:8]))[0]
        return read_wstr(addr)
    finally:
        com_release(store)


def device_form_factor(dev_ptr):
    store = c_void_p()
    hr = vcall(dev_ptr, DEV_OPENSTORE, HRESULT, [c_int, POINTER(c_void_p)], STGM_READ, byref(store))
    if hr != 0 or not store:
        return -1
    try:
        pv = PROPVARIANT()
        hr = vcall(store, PS_GETVALUE, HRESULT, [POINTER(PROPERTYKEY), POINTER(PROPVARIANT)],
                   byref(PKEY_AudioEndpoint_FormFactor), byref(pv))
        if hr != 0 or pv.vt != 3:  # VT_I4
            return -1
        return struct.unpack("<i", bytes(pv.data[:4]))[0]
    finally:
        com_release(store)


def endpoint_peak(dev_ptr):
    try:
        meter = query_interface(dev_ptr, "IAudioMeterInformation")
        if not meter:
            return 0.0
        try:
            val = c_float()
            hr = vcall(meter, AMI_GETPEAK, HRESULT, [POINTER(c_float)], byref(val))
            return float(val.value) if hr == 0 else 0.0
        finally:
            com_release(meter)
    except Exception:
        return 0.0


# ----------------------------------------------------------------------------
# 图标提取（HICON -> PNG base64，用于应用混音器头像）
# ----------------------------------------------------------------------------

_icon_cache = {}

shell32.ExtractIconExW.argtypes = [c_wchar_p, c_int, POINTER(c_void_p), POINTER(c_void_p), c_uint32]
shell32.ExtractIconExW.restype = c_uint32
user32.DestroyIcon.argtypes = [c_void_p]
user32.DestroyIcon.restype = c_int
user32.GetDC.argtypes = [c_void_p]
user32.GetDC.restype = c_void_p
user32.ReleaseDC.argtypes = [c_void_p, c_void_p]
gdi32.CreateCompatibleDC.argtypes = [c_void_p]
gdi32.CreateCompatibleDC.restype = c_void_p
gdi32.DeleteDC.argtypes = [c_void_p]
gdi32.SelectObject.argtypes = [c_void_p, c_void_p]
gdi32.SelectObject.restype = c_void_p
gdi32.DeleteObject.argtypes = [c_void_p]
user32.DrawIconEx.argtypes = [c_void_p, c_int, c_int, c_void_p, c_int, c_int, c_uint32, c_void_p, c_uint32]
user32.DrawIconEx.restype = c_int
gdi32.CreateDIBSection.argtypes = [c_void_p, POINTER(BITMAPINFOHEADER), c_uint32,
                                   POINTER(c_void_p), c_void_p, c_uint32]
gdi32.CreateDIBSection.restype = c_void_p


def _png_encode(width, height, rgba_rows):
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data +
                struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    raw = b"".join(b"\x00" + row for row in rgba_rows)
    return (b"\x89PNG\r\n\x1a\n" +
            chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(raw, 9)) +
            chunk(b"IEND", b""))


def icon_to_png_base64(exe_path, size=48):
    """从 exe 提取图标，缩放为 size×size RGBA PNG，返回 data URI。"""
    try:
        large = c_void_p()
        small = c_void_p()
        n = shell32.ExtractIconExW(exe_path, 0, byref(large), byref(small), 1)
        icon = large if large else small
        if not n or not icon:
            return None
        try:
            bmi = BITMAPINFOHEADER()
            bmi.biSize = sizeof(BITMAPINFOHEADER)
            bmi.biWidth = size
            bmi.biHeight = -size  # top-down
            bmi.biPlanes = 1
            bmi.biBitCount = 32
            bmi.biCompression = 0
            bits = c_void_p()
            hdc_screen = user32.GetDC(None)
            hdc = gdi32.CreateCompatibleDC(hdc_screen)
            hbmp = gdi32.CreateDIBSection(hdc, byref(bmi), 0, byref(bits), None, 0)
            if not hbmp or not bits:
                gdi32.DeleteDC(hdc)
                user32.ReleaseDC(None, hdc_screen)
                return None
            old = gdi32.SelectObject(hdc, hbmp)
            user32.DrawIconEx(hdc, 0, 0, icon, size, size, 0, None, 3)  # DI_NORMAL
            gdi32.SelectObject(hdc, old)
            buf = (c_ubyte * (size * size * 4)).from_address(bits.value)
            data = bytes(buf)
            gdi32.DeleteObject(hbmp)
            gdi32.DeleteDC(hdc)
            user32.ReleaseDC(None, hdc_screen)

            rows = []
            for y in range(size):
                row = bytearray()
                for x in range(size):
                    i = (y * size + x) * 4
                    b, g, r, a = data[i], data[i + 1], data[i + 2], data[i + 3]
                    row += bytes((r, g, b, a))
                rows.append(bytes(row))
            png = _png_encode(size, size, rows)
            import base64
            return "data:image/png;base64," + base64.b64encode(png).decode("ascii")
        finally:
            user32.DestroyIcon(icon)
            if small and icon is not small:
                user32.DestroyIcon(small)
    except Exception:
        return None


def process_info(pid):
    """返回 (进程名, exe 全路径)，失败返回 (None, None)。"""
    if not pid:
        return None, None
    try:
        PROCESS_QUERY_LIMITED = 0x1000
        h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED, False, pid)
        if not h:
            return None, None
        try:
            buf = ctypes.create_unicode_buffer(32768)
            size = c_uint32(32768)
            if not kernel32.QueryFullProcessImageNameW(h, 0, buf, byref(size)):
                return None, None
            path = buf.value
            if not path:
                return None, None
            name = os.path.splitext(os.path.basename(path))[0]
            return (name or None), path
        finally:
            kernel32.CloseHandle(h)
    except Exception:
        return None, None


kernel32.OpenProcess.argtypes = [c_ulong, c_int, c_ulong]
kernel32.OpenProcess.restype = c_void_p
kernel32.CloseHandle.argtypes = [c_void_p]
kernel32.CloseHandle.restype = c_int
kernel32.QueryFullProcessImageNameW.argtypes = [c_void_p, c_ulong, c_wchar_p, POINTER(c_uint32)]
kernel32.QueryFullProcessImageNameW.restype = c_int


# ----------------------------------------------------------------------------
# 会话枚举
# ----------------------------------------------------------------------------


def _state_of(ctl):
    st = c_int()
    if vcall(ctl, SC_GETSTATE, HRESULT, [POINTER(c_int)], byref(st)) == 0:
        return st.value
    return 0


def _display_name(ctl2):
    out = c_wchar_p()
    if vcall(ctl2, SC_GETNAME, HRESULT, [POINTER(c_wchar_p)], byref(out)) != 0:
        return ""
    name = read_wstr(cast(out, c_void_p).value) or ""
    if name.startswith("@"):
        return ""
    return name


def _instance_id(ctl2):
    out = c_wchar_p()
    if vcall(ctl2, SC2_GETINSTANCEID, HRESULT, [POINTER(c_wchar_p)], byref(out)) != 0:
        return None
    return read_wstr(cast(out, c_void_p).value)


def _pid_of(ctl2):
    pid = c_uint32()
    if vcall(ctl2, SC2_GETPID, HRESULT, [POINTER(c_uint32)], byref(pid)) != 0:
        return 0
    return pid.value


def _is_system_sounds(ctl2):
    try:
        return vcall(ctl2, SC2_ISSYSTEMSOUNDS, HRESULT, []) == 0  # S_OK == 是系统声音
    except Exception:
        return False


def _session_peak(ctl):
    meter = query_interface(ctl, "IAudioMeterInformation")
    if not meter:
        return 0.0
    try:
        val = c_float()
        if vcall(meter, AMI_GETPEAK, HRESULT, [POINTER(c_float)], byref(val)) != 0:
            return 0.0
        return float(val.value)
    finally:
        com_release(meter)


class Audio(object):
    def __init__(self):
        co_init()

    # -- 主音量 ---------------------------------------------------------
    def _master(self):
        enum = device_enumerator()
        dev = default_device(enum)
        if not dev:
            return None, None, None
        return enum, dev, endpoint_volume(dev)

    def set_master(self, value):
        enum, dev, epv = self._master()
        if not epv:
            return {"ok": False, "error": "无法获取主音量接口"}
        try:
            v = max(0.0, min(1.0, float(value)))
            hr = vcall(epv, EPV_SETSCALAR, HRESULT, [c_float, POINTER(GUID)], c_float(v), byref(NULL_GUID))
            return {"ok": hr == 0}
        finally:
            com_release(epv)
            com_release(dev)
            com_release(enum)

    def set_master_mute(self, value):
        enum, dev, epv = self._master()
        if not epv:
            return {"ok": False, "error": "无法获取主音量接口"}
        try:
            hr = vcall(epv, EPV_SETMUTE, HRESULT, [c_int, POINTER(GUID)],
                       c_int(1 if value else 0), byref(NULL_GUID))
            return {"ok": hr == 0}
        finally:
            com_release(epv)
            com_release(dev)
            com_release(enum)

    # -- 会话 -----------------------------------------------------------
    def _iter_sessions(self, dev):
        """产出 (ctl2, simplevolume, peak, group_key, info dict)"""
        mgr = session_manager(dev)
        if not mgr:
            return
        try:
            enum = c_void_p()
            if vcall(mgr, SM_GETENUM, HRESULT, [POINTER(c_void_p)], byref(enum)) != 0 or not enum:
                return
            try:
                count = c_int()
                if vcall(enum, SE_GETCOUNT, HRESULT, [POINTER(c_int)], byref(count)) != 0:
                    return
                for i in range(count.value):
                    ctl = c_void_p()
                    if vcall(enum, SE_GETSESSION, HRESULT, [c_int, POINTER(c_void_p)], i, byref(ctl)) != 0:
                        continue
                    if not ctl:
                        continue
                    ctl2 = query_interface(ctl, "IAudioSessionControl2")
                    sav = query_interface(ctl, "ISimpleAudioVolume")
                    if not ctl2 or not sav:
                        if ctl2:
                            com_release(ctl2)
                        if sav:
                            com_release(sav)
                        continue
                    try:
                        yield ctl, ctl2, sav
                    finally:
                        pass
                    com_release(ctl2)
                    com_release(sav)
                    com_release(ctl)
            finally:
                com_release(enum)
        finally:
            com_release(mgr)

    def snapshot(self, with_icons=True, with_peaks=True):
        result = {
            "ok": True,
            "master": {"volume": 0.0, "mute": False, "peak": 0.0},
            "devices": [],
            "sessions": [],
            "defaultDeviceId": None,
            "host": os.environ.get("COMPUTERNAME", ""),
        }
        try:
            enum = device_enumerator()
        except Exception as exc:
            result["ok"] = False
            result["error"] = str(exc)
            return result

        dev = default_device(enum)
        if not dev:
            result["ok"] = False
            result["error"] = "没有可用的音频输出设备"
            com_release(enum)
            return result

        default_id = device_id(dev)
        result["defaultDeviceId"] = default_id

        epv = endpoint_volume(dev)
        if epv:
            try:
                vol = c_float()
                mute = c_int()
                if vcall(epv, EPV_GETSCALAR, HRESULT, [POINTER(c_float)], byref(vol)) == 0:
                    result["master"]["volume"] = float(vol.value)
                if vcall(epv, EPV_GETMUTE, HRESULT, [POINTER(c_int)], byref(mute)) == 0:
                    result["master"]["mute"] = bool(mute.value)
            finally:
                com_release(epv)
        if with_peaks:
            result["master"]["peak"] = endpoint_peak(dev)

        # 设备列表
        try:
            col = c_void_p()
            if vcall(enum, ENUM_ENDPOINTS, HRESULT, [c_int, c_int, POINTER(c_void_p)],
                     0, DEVICE_STATE_ACTIVE, byref(col)) == 0 and col:
                try:
                    n = c_int()
                    vcall(col, SE_GETCOUNT, HRESULT, [POINTER(c_int)], byref(n))
                    for i in range(n.value):
                        d = c_void_p()
                        if vcall(col, SE_GETSESSION, HRESULT, [c_int, POINTER(c_void_p)], i, byref(d)) != 0 or not d:
                            continue
                        try:
                            did = device_id(d)
                            result["devices"].append({
                                "id": did,
                                "name": device_friendly_name(d) or "未知设备",
                                "formFactor": device_form_factor(d),
                                "isDefault": did == default_id,
                                "peak": endpoint_peak(d) if with_peaks else 0.0,
                            })
                        finally:
                            com_release(d)
                finally:
                    com_release(col)
        except Exception:
            pass

        # 会话列表（按进程名合并）
        sessions = {}
        try:
            for ctl, ctl2, sav in self._iter_sessions(dev):
                try:
                    if _state_of(ctl2) == 2:  # 已过期
                        continue
                    pid = _pid_of(ctl2)
                    is_sys = _is_system_sounds(ctl2)
                    name, path = process_info(pid)
                    if is_sys:
                        name = "系统声音"
                    if not name:
                        continue
                    key = name.lower()
                    vol = c_float()
                    mute = c_int()
                    vcall(sav, SAV_GETVOLUME, HRESULT, [POINTER(c_float)], byref(vol))
                    vcall(sav, SAV_GETMUTE, HRESULT, [POINTER(c_int)], byref(mute))
                    peak = _session_peak(ctl2) if with_peaks else 0.0

                    entry = sessions.get(key)
                    if entry is None:
                        icon = None
                        if with_icons and path and not is_sys:
                            icon = _icon_cache.get(path)
                            if icon is None and os.path.exists(path):
                                icon = icon_to_png_base64(path)
                                if icon:
                                    _icon_cache[path] = icon
                        entry = {
                            "id": key,
                            "pid": pid,
                            "name": name,
                            "title": _display_name(ctl2) if not is_sys else "",
                            "volume": float(vol.value),
                            "mute": bool(mute.value),
                            "peak": peak,
                            "icon": icon or "",
                            "system": is_sys,
                            "instances": 1,
                        }
                        sessions[key] = entry
                    else:
                        entry["instances"] += 1
                        entry["peak"] = max(entry["peak"], peak)
                except Exception:
                    continue
        except Exception:
            pass

        result["sessions"] = sorted(
            sessions.values(),
            key=lambda s: (not s["system"], s["name"].lower()))

        com_release(dev)
        com_release(enum)
        return result

    def peaks(self):
        """轻量峰值集合，用于 20fps 电平动画。"""
        out = {"ok": True, "master": 0.0, "sessions": {}}
        try:
            enum = device_enumerator()
            dev = default_device(enum)
            if not dev:
                com_release(enum)
                return out
            try:
                out["master"] = endpoint_peak(dev)
                for ctl, ctl2, sav in self._iter_sessions(dev):
                    try:
                        pid = _pid_of(ctl2)
                        if _is_system_sounds(ctl2):
                            name = "系统声音"
                        else:
                            name, _ = process_info(pid)
                        if not name:
                            continue
                        key = name.lower()
                        p = _session_peak(ctl2)
                        if p > out["sessions"].get(key, 0.0):
                            out["sessions"][key] = p
                    except Exception:
                        continue
            finally:
                com_release(dev)
                com_release(enum)
        except Exception as exc:
            out["ok"] = False
            out["error"] = str(exc)
        return out

    def _target_sessions(self, dev, key):
        found = []
        try:
            for ctl, ctl2, sav in self._iter_sessions(dev):
                try:
                    pid = _pid_of(ctl2)
                    if _is_system_sounds(ctl2):
                        name = "系统声音"
                    else:
                        name, _ = process_info(pid)
                    if name and name.lower() == key:
                        com_release(ctl2)
                        found.append(sav)
                except Exception:
                    continue
        except Exception:
            pass
        return found

    def set_session(self, key, value=None, mute=None):
        enum = device_enumerator()
        dev = default_device(enum)
        if not dev:
            com_release(enum)
            return {"ok": False, "error": "没有可用的音频输出设备"}
        try:
            targets = self._target_sessions(dev, (key or "").lower())
            if not targets:
                return {"ok": False, "error": "应用已退出或无活动会话"}
            applied = 0
            for sav in targets:
                try:
                    if value is not None:
                        hr = vcall(sav, SAV_SETVOLUME, HRESULT, [c_float, POINTER(GUID)],
                                   c_float(max(0.0, min(1.0, float(value)))), byref(NULL_GUID))
                        applied += 1 if hr == 0 else 0
                    if mute is not None:
                        hr = vcall(sav, SAV_SETMUTE, HRESULT, [c_int, POINTER(GUID)],
                                   c_int(1 if mute else 0), byref(NULL_GUID))
                        applied += 1 if hr == 0 else 0
                finally:
                    com_release(sav)
            return {"ok": applied > 0, "applied": applied}
        finally:
            com_release(dev)
            com_release(enum)

    # -- 设备切换 -------------------------------------------------------
    def set_default_device(self, device_id_value):
        if not device_id_value:
            return {"ok": False, "error": "无效设备"}
        for clsid, iid in ((CLSID_CPolicyConfigVista, IID_IPolicyConfigVista),
                           (CLSID_CPolicyConfig, IID["IPolicyConfig"])):
            try:
                policy = create_instance(clsid, iid)
            except Exception:
                continue
            try:
                ok = False
                for role in (0, 1, 2):
                    try:
                        hr = vcall(policy, PC_SETDEFAULT, HRESULT, [c_wchar_p, c_int],
                                   c_wchar_p(device_id_value), role)
                        ok = ok or hr == 0
                    except Exception:
                        break
                if ok:
                    return {"ok": True}
            finally:
                com_release(policy)
        return {"ok": False, "error": "系统拒绝切换默认设备"}


# ----------------------------------------------------------------------------
# Equalizer APO 集成
# ----------------------------------------------------------------------------

APO_CANDIDATES = [
    r"C:\Program Files\EqualizerAPO\config\config.txt",
    r"C:\Program Files (x86)\EqualizerAPO\config\config.txt",
]


def apo_config_path():
    env = os.environ.get("EQUALIZERAPO_CONFIG")
    if env and os.path.isdir(os.path.dirname(env)):
        return env
    for p in APO_CANDIDATES:
        if os.path.isdir(os.path.dirname(p)):
            return p
    return None


def build_apo_config(bands, preamp):
    freqs = [int(b.get("freq")) for b in bands]
    gains = float(preamp) if preamp is not None else 0.0
    lines = ["# Generated by VolumeForge — %d-band graphic EQ" % len(bands)]
    lines.append("Preamp: %.1f dB" % gains)
    parts = []
    for f, b in zip(freqs, bands):
        parts.append("%d %.1f" % (f, float(b.get("gain", 0.0))))
    lines.append("GraphicEQ: " + "; ".join(parts))
    lines.append("")
    return "\n".join(lines)


def apply_eq(bands, preamp):
    path = apo_config_path()
    if not path:
        return {"ok": False, "reason": "apo_missing",
                "message": "未检测到 Equalizer APO。安装后即可让均衡器作用于全系统声音。"}
    content = build_apo_config(bands, preamp)
    try:
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        return {"ok": True, "path": path}
    except PermissionError:
        return {"ok": False, "reason": "elevation_required",
                "message": "写入 Equalizer APO 配置需要管理员权限，请以管理员身份重启本应用。"}
    except Exception as exc:
        return {"ok": False, "reason": "write_failed", "message": str(exc)}


def export_eq(path, bands, preamp):
    try:
        d = os.path.dirname(os.path.abspath(path))
        if d and not os.path.isdir(d):
            os.makedirs(d, exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(build_apo_config(bands, preamp))
        return {"ok": True, "path": path}
    except Exception as exc:
        return {"ok": False, "message": str(exc)}


# ----------------------------------------------------------------------------
# 指令处理
# ----------------------------------------------------------------------------


def handle(audio, req):
    cmd = req.get("cmd")
    if cmd == "ping":
        return {"ok": True, "pong": True}
    if cmd == "snapshot":
        return audio.snapshot(with_icons=req.get("icons", True),
                              with_peaks=req.get("peaks", True))
    if cmd == "peaks":
        return audio.peaks()
    if cmd == "setMaster":
        return audio.set_master(req.get("value", 0))
    if cmd == "setMasterMute":
        return audio.set_master_mute(bool(req.get("value")))
    if cmd == "setSession":
        return audio.set_session(req.get("id"), value=req.get("value"))
    if cmd == "setSessionMute":
        return audio.set_session(req.get("id"), mute=bool(req.get("value")))
    if cmd == "setDefault":
        return audio.set_default_device(req.get("deviceId"))
    if cmd == "apoStatus":
        p = apo_config_path()
        return {"ok": True, "installed": bool(p), "configPath": p}
    if cmd == "applyEq":
        return apply_eq(req.get("bands") or [], req.get("preamp") or 0)
    if cmd == "exportEq":
        return export_eq(req.get("path"), req.get("bands") or [], req.get("preamp") or 0)
    if cmd == "openSoundSettings":
        try:
            os.startfile("ms-settings:sound")
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "message": str(exc)}
    if cmd == "theme":  # 让 Windows 应用模式跟随
        return {"ok": True}
    return {"ok": False, "error": "unknown cmd: %s" % cmd}


def selftest():
    out = {}
    audio = Audio()
    try:
        snap = audio.snapshot()
        out["snapshot_ok"] = snap.get("ok")
        out["master"] = snap.get("master")
        out["devices"] = [(d["name"], d["isDefault"]) for d in snap.get("devices", [])]
        out["sessions"] = [(s["name"], round(s["volume"], 2), s["mute"],
                            bool(s["icon"]), round(s["peak"], 3))
                           for s in snap.get("sessions", [])]
        out["device_switch"] = audio.set_default_device(snap.get("defaultDeviceId"))
        out["apo"] = apo_config_path()
        out["peaks"] = audio.peaks().get("master")
    except Exception as exc:
        import traceback
        out["error"] = str(exc)
        out["trace"] = traceback.format_exc()
    return out


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")

    if "--selftest" in sys.argv:
        print(json.dumps(selftest(), ensure_ascii=False, indent=2))
        return

    if "--oneshot" in sys.argv:
        idx = sys.argv.index("--oneshot")
        req = json.loads(sys.argv[idx + 1]) if idx + 1 < len(sys.argv) else {}
        audio = Audio()
        print(json.dumps(handle(audio, req), ensure_ascii=False))
        return

    audio = Audio()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            resp = {"ok": False, "error": "bad json"}
        else:
            try:
                resp = handle(audio, req)
            except Exception as exc:
                resp = {"ok": False, "error": str(exc)}
        try:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception:
            break


if __name__ == "__main__":
    main()
