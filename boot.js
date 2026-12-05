const service = (process.env.SERVICE || '').trim().toLowerCase();

if (service === 'gateway') {
  require('./gateway.js');
} else if (['user', 'driver', 'payment', 'ride'].includes(service)) {
  process.argv[2] = service;
  require('./service.js');
} else {
  console.error('Biến môi trường SERVICE phải là một trong: user, driver, payment, ride, gateway');
  process.exit(1);
}
