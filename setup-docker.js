// Docker Compose nạp .env ở thư mục dự án. Không ghi đè khóa người dùng đã đặt.
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');

const env = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '';
const keys = ['AUTH_SECRET', 'INTERNAL_TOKEN'];
const missing = keys.filter(key => !new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(env));
if (missing.length) {
  const lines = missing.map(key => key + '=' + randomBytes(32).toString('hex'));
  fs.appendFileSync('.env', (env.endsWith('\n') || !env ? '' : '\n') + lines.join('\n') + '\n', { mode: 0o600 });
  console.log('Đã thêm vào .env:', missing.join(', '));
} else {
  console.log('Giữ nguyên các khóa trong .env.');
}
