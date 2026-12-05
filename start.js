const { spawn } = require('node:child_process');

const ports = {
  user: Number(process.env.USER_PORT || 3001),
  driver: Number(process.env.DRIVER_PORT || 3002),
  payment: Number(process.env.PAYMENT_PORT || 3003),
  ride: Number(process.env.RIDE_PORT || 3004)
};

const serviceEnv = {
  ...process.env,
  USER_URL: process.env.USER_URL || `http://localhost:${ports.user}`,
  DRIVER_URL: process.env.DRIVER_URL || `http://localhost:${ports.driver}`,
  PAYMENT_URL: process.env.PAYMENT_URL || `http://localhost:${ports.payment}`,
  RIDE_URL: process.env.RIDE_URL || `http://localhost:${ports.ride}`
};

const jobs = Object.entries(ports).map(([name, port]) =>
  spawn(process.execPath, ['service.js', name], {
    stdio: 'inherit',
    env: { ...serviceEnv, PORT: String(port) }
  })
);

jobs.push(spawn(process.execPath, ['gateway.js'], { stdio: 'inherit', env: serviceEnv }));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const p of jobs) p.kill();
    process.exit();
  });
}
