#!/usr/bin/env node
'use strict';
/*
 * 生成开发管理员 TOTP 密钥（Base32）。
 * 用法：
 *   node tools/dev-mfa-secret.js 管理员账号名
 *
 * 输出内容可直接写入启动环境变量；密钥只显示一次，请妥善保存。
 */
const crypto = require('crypto');
const name = String(process.argv[2] || 'Admin').trim() || 'Admin';
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

const secret = base32(crypto.randomBytes(20));
const label = encodeURIComponent('SKYLINE:' + name);
const uri = 'otpauth://totp/' + label + '?secret=' + secret +
  '&issuer=' + encodeURIComponent('SKYLINE') + '&algorithm=SHA1&digits=6&period=30';

console.log('管理员账号: ' + name);
console.log('TOTP Secret (Base32): ' + secret);
console.log('otpauth URI: ' + uri);
console.log('');
console.log('在 Authenticator 中手动输入密钥，或粘贴 otpauth URI 生成二维码。');
console.log('启动示例:');
console.log('DEV_ADMIN_NAMES=' + name + ' \\');
console.log('DEV_TOTP_SECRET=' + secret + ' \\');
console.log('node server.js');
