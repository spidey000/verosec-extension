const ENVIRONMENTS = Object.freeze({
  dev: Object.freeze({label: 'Dev', origin: 'https://verosec-dev.sites.gg0099.top', queue: true}),
  production: Object.freeze({label: 'Producción', origin: 'https://verosec.sites.gg0099.top', queue: false}),
});

async function selectedEnvironment() {
  const {environment} = await chrome.storage.local.get('environment');
  return environment === 'production' ? 'production' : 'dev';
}

function operationEnvironment(operation) {
  return operation.environment ?? 'dev';
}
