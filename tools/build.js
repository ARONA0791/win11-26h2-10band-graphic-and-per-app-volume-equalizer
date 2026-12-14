'use strict';
/* ==========================================================================
   打包 VolumeForge 为 Windows 便携版（无需安装）
     node tools/build.js
   产物：dist/VolumeForge-win32-x64/VolumeForge.exe
   ========================================================================== */

const path = require('path');
const fs = require('fs');

async function main() {
  const packager = require('@electron/packager');
  const root = path.join(__dirname, '..');

  console.log('[build] 生成图标…');
  require('./make-icon.js');

  console.log('[build] 开始打包（首次约需 1-3 分钟）…');
  const appPaths = await packager({
    dir: root,
    name: 'VolumeForge',
    platform: 'win32',
    arch: 'x64',
    out: path.join(root, 'dist'),
    icon: path.join(root, 'assets', 'icon.ico'),
    overwrite: true,
    prune: true,
    asar: false,
    electronZipDir: path.join(root, '.zips'),
    appVersion: '1.0.0',
    buildVersion: '1.0.0',
    appCopyright: 'MIT Licensed',
    ignore: [
      /^\/dist($|\/)/,
      /^\/tools($|\/)/,
      /^\/\.git($|\/)/,
      /^\/shot.*\.png$/,
      /^\/README\.md$/,
    ],
    win32metadata: {
      CompanyName: 'VolumeForge',
      FileDescription: 'VolumeForge 音量均衡器',
      ProductName: 'VolumeForge',
      InternalName: 'VolumeForge',
      OriginalFilename: 'VolumeForge.exe',
    },
  });

  const out = appPaths[0];
  console.log('[build] 完成：' + out);
  const exe = path.join(out, 'VolumeForge.exe');
  console.log('[build] 可执行文件：' + exe + ' (' + (fs.statSync(exe).size / 1048576).toFixed(1) + ' MB)');
}

main().catch((err) => {
  console.error('[build] 失败：', err);
  process.exit(1);
});
