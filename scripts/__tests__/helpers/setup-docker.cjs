// Docker command-boundary fixture for the public setup CLI (#2134).
const fs = require('node:fs');
const { parseEnv } = require('node:util');
const yaml = require('yaml');
const args = process.argv.slice(2);
fs.appendFileSync('calls', args.join(' ') + '\n');
const state = JSON.parse(fs.readFileSync('docker-state.json', 'utf8'));
const save = () => fs.writeFileSync('docker-state.json', JSON.stringify(state));
const out = v => process.stdout.write(typeof v === 'string' ? v + '\n' : JSON.stringify(v) + '\n');
const die = () => process.exit(1);
if (args[0] === 'ps') { if (state.failPs) { process.stderr.write('Injected docker ps failure\n'); die(); } out(state.containers ? 'erp_backend\nerp_postgres' : ''); }
else if (args[0] === 'container') { if (!state.containers) die(); out('sha256:installed'); }
else if (args[0] === 'image' && args[1] === 'ls') {
  if (state.failImageLs === true || state.failImageLs === args.at(-1)) die();
  out(state.tags[args.at(-1)] || '');
}
else if (args[0] === 'image' && args[1] === 'inspect') {
  const image = args.at(-1);
  if (state.failAppImageInspect && image.startsWith('blur88/erp2:v')) die();
  if (state.failAppVersionRead && image === 'sha256:checked-backend') die();
  if (args.includes('{{json .Config.Env}}')) out([`APP_VERSION=${image === 'sha256:installed' ? state.installed : state.imageVersion || '2.0.0'}`]);
  else if (image in state.tags) out(state.tags[image]);
  else die();
}
else if (args[0] === 'pull') {
  if (state.failPullImage === args[1]) die();
  if (state.missingImage && args[1].endsWith('-frontend')) die();
  state.tags[args[1]] = `sha256:checked-${args[1].split('-').at(-1)}`; save();
}
else if (args[0] === 'tag') {
  state.tagCalls = (state.tagCalls || 0) + 1;
  if (state.failTag === state.tagCalls) { save(); die(); }
  state.tags[args[2]] = state.tags[args[1]] || args[1]; save();
}
else if (args[0] === 'image' && args[1] === 'rm') { delete state.tags[args.at(-1)]; save(); }
else if (args[0] === 'exec') { if (state.noPostgres) die(); out(state.postgres || '190000'); }
else if (args[0] === 'compose') {
  if (args.includes('version')) process.exit(0);
  const file = args[args.indexOf('-f') + 1];
  const envFile = args.includes('--env-file') ? args[args.indexOf('--env-file') + 1] : '.env';
  const env = { ...parseEnv(fs.readFileSync(envFile, 'utf8')), ...process.env };
  const interpolate = value => {
    if (typeof value === 'string') return value.replace(/\$\{([A-Z_]+)(?:(:-|:\?)([^}]*))?\}/g, (_, key, op, fallback) => {
      if (env[key]) return env[key];
      if (op === ':?') { process.stderr.write(`${key} is required\n`); die(); }
      return op === ':-' ? fallback : '';
    });
    if (Array.isArray(value)) return value.map(interpolate);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,interpolate(v)]));
    return value;
  };
  const config = interpolate(yaml.parse(fs.readFileSync(file, 'utf8')));
  for (const service of Object.values(config.services)) if (Array.isArray(service.environment)) service.environment = Object.fromEntries(service.environment.map(s => { const i = s.indexOf('='); return [s.slice(0,i), s.slice(i+1)]; }));
  const staged = fs.readdirSync('.').filter(n => n.startsWith('.erp2-setup.'));
  for (const dir of staged) for (const name of fs.readdirSync(dir)) {
    const mode = fs.statSync(`${dir}/${name}`).mode & 0o777;
    if (mode !== 0o600) throw Error(`Temporary file ${name} has mode ${mode.toString(8)}`);
  }
  if (args.includes('config')) {
    if (state.failConfig) die();
    if (!/^[0-9]+$/.test(env.PORT || '3001')) { process.stderr.write('invalid containerPort: ' + env.PORT); die(); }
    if (!args.includes('-q')) {
      if (state.failConfigResolve) die();
      if (state.missingComposeImage) delete config.services[state.missingComposeImage].image;
      out(config);
    }
    fs.appendFileSync('config-observations', JSON.stringify({ compose: fs.readFileSync(file, 'utf8'), env: fs.readFileSync(envFile, 'utf8'), node: config.services.backend.environment.NODE_ENV }) + '\n');
  } else if (args.includes('up')) {
    state.up = { compose: fs.readFileSync(file, 'utf8'), env: fs.readFileSync(envFile, 'utf8'), node: config.services.backend.environment.NODE_ENV }; save();
    if (state.failUp) die();
  }
}
else throw Error('Unexpected docker command: ' + args.join(' '));
