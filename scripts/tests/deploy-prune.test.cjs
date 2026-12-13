'use strict';
// Runs the real scripts/deploy-prune.sh against a fake Docker that keeps its containers
// and images in a JSON file and simulates container/image prune, so each test can see
// exactly what ran, in which order, and what survived. No Docker, sudo or network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '../..');
const id = n => `sha256:${String(n).padStart(64, '0')}`;
const ROLLBACK = 'escowear:rollback-20261213010203-aaaaaaaaaaa2';
const PIN = 'escowear-rollback-pin';
const PIN_LABEL = 'escowear.rollback-pin';

// Fake Docker CLI: answers only the calls deploy-prune.sh makes; anything else fails.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.FAKE_DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const line = args.join(' ');
state.calls.push(line);
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const out = text => { if (text) process.stdout.write(text + '\\n'); };
const done = (code = 0) => { save(); process.exit(code); };
const byName = ref => state.containers.find(c => c.id === ref || c.name === ref);
if (args[0] === 'compose' && line.endsWith(' ps -aq web')) {
  if (state.fail.includes('compose')) done(1);
  // "live" is always listed, so a test can give it labels Compose would not have matched.
  out(state.containers.filter(c => c.id === 'live' || (c.project === 'escowear' && c.service === 'web')).map(c => c.id).join('\\n'));
  done();
}
if (line.startsWith('inspect -f {{index .Config.Labels "com.docker.compose.project"}}')) {
  const c = byName(args[args.length - 1]);
  if (!c) done(1);
  out([c.project || '', c.service || '', c.state, c.health || 'none', c.image].join(' '));
  done();
}
if (line.startsWith('image inspect -f {{.Id}} ')) {
  const image = state.images.find(i => i.ref === args[4]);
  if (!image) done(1);
  out(image.id); done();
}
if (line === 'container prune -f') {
  const gone = state.containers.filter(c => c.state !== 'running');
  state.containers = state.containers.filter(c => c.state === 'running');
  out('Deleted Containers:\\n' + gone.map(c => c.id).join('\\n') + '\\n\\nTotal reclaimed space: 12MB');
  done();
}
if (line.startsWith('container inspect -f {{index .Config.Labels "${PIN_LABEL}"}} ')) {
  const c = byName(args[4]);
  if (!c) done(1);
  out((c.labels || {})['${PIN_LABEL}'] || '<no value>'); done();
}
if (args[0] === 'rm' && args.length === 2) {
  state.containers = state.containers.filter(c => c !== byName(args[1])); done();
}
if (args[0] === 'create') {
  if (state.fail.includes('create')) done(1);
  const [, nameFlag, name, labelFlag, label, ref] = args;
  if (nameFlag !== '--name' || labelFlag !== '--label' || args.length !== 6) done(98);
  const image = state.images.find(i => i.ref === ref);
  if (!image || byName(name)) done(1);
  const [key, value] = label.split('=');
  state.containers.push({ id: 'pin' + state.calls.length, name, image: image.id, state: 'created', labels: { [key]: value } });
  done();
}
if (line.startsWith('inspect -f {{.Image}} ')) {
  const c = byName(args[3]);
  if (!c) done(1);
  out(c.image); done();
}
if (line === 'image prune -af') {
  const used = new Set(state.containers.map(c => c.image));
  state.images = state.images.filter(i => used.has(i.id) && !state.after.includes('lose-rollback') || i.id === state.liveImage);
  if (state.after.includes('stop-live')) state.containers.find(c => c.id === 'live').state = 'exited';
  out('Deleted Images:\\nuntagged: something\\n\\nTotal reclaimed space: 3.4GB');
  done();
}
process.stderr.write('fake docker: unexpected call ' + line + '\\n');
done(97);
`;

function live(overrides = {}) {
  return { id: 'live', image: id(1), project: 'escowear', service: 'web', state: 'running', health: 'healthy', ...overrides };
}
function images() {
  return [
    { ref: 'escowear:release-aaaaaaaaaaa1', id: id(1) },
    { ref: 'escowear:release-aaaaaaaaaaa3', id: id(3) },
    { ref: ROLLBACK, id: id(2) },
    { ref: 'escowear:rollback-20261201010203-aaaaaaaaaaa9', id: id(9) },
    { ref: 'devkofi:latest', id: id(11) },
    { ref: 'mongo:7', id: id(12) },
  ];
}

function fixture({ containers = [live()], imgs = images(), previous = `${ROLLBACK}\n`, fail = [], after = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escowear-prune-test-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts/deploy-prune.sh'), path.join(dir, 'scripts/deploy-prune.sh'));
  const docker = path.join(dir, 'docker');
  fs.writeFileSync(docker, FAKE_DOCKER, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'scripts/deploy.conf'), fs.readFileSync(path.join(ROOT, 'scripts/deploy.conf'), 'utf8')
    .replace(/^DEPLOY_DOCKER=.*$/m, `DEPLOY_DOCKER="${docker}"`));
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services: {}\n');
  fs.mkdirSync(path.join(dir, '.deploy-state'), { mode: 0o700 });
  if (previous !== null) fs.writeFileSync(path.join(dir, '.deploy-state/previous-image'), previous, { mode: 0o600 });
  const stateFile = path.join(dir, 'state.json');
  const liveImage = (containers.find(c => c.id === 'live') || {}).image || null;
  fs.writeFileSync(stateFile, JSON.stringify({ containers, images: imgs, fail, after, liveImage, calls: [] }));
  const env = { PATH: process.env.PATH, FAKE_DOCKER_STATE: stateFile };
  const run = (args = []) => spawnSync('bash', [path.join(dir, 'scripts/deploy-prune.sh'), ...args], { encoding: 'utf8', env });
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const prunes = () => state().calls.filter(c => /prune/.test(c));
  return { dir, env, run, state, prunes, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('prunes stopped containers, pins the rollback image, then prunes unused images', t => {
  const f = fixture({
    containers: [
      live(),
      { id: 'old', image: id(3), project: 'escowear', service: 'web', state: 'exited' },
      { id: 'other-stopped', image: id(11), project: 'devkofi', service: 'app', state: 'exited' },
      { id: 'mongo', image: id(12), project: 'sshbridge', service: 'mongo', state: 'running', health: 'none' },
      { id: 'oldpin', name: PIN, image: id(9), state: 'created', labels: { [PIN_LABEL]: 'true' } },
    ],
  });
  t.after(f.cleanup);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const calls = f.state().calls;
  const at = text => calls.findIndex(c => c.startsWith(text));
  assert.ok(at('container prune -f') >= 0 && at('container prune -f') < at('create '), 'container prune before pin');
  assert.ok(at('create ') < at('image prune -af'), 'pin before image prune');
  assert.ok(calls.includes(`create --name ${PIN} --label ${PIN_LABEL}=true ${ROLLBACK}`));
  // Running containers of every project survive; stopped ones (any project) and the old pin go.
  assert.deepEqual(f.state().containers.map(c => c.name || c.id).sort(), ['live', 'mongo', PIN].sort());
  assert.deepEqual(f.state().images.map(i => i.ref).sort(), ['escowear:release-aaaaaaaaaaa1', ROLLBACK, 'mongo:7'].sort());
  assert.match(result.stdout, /^\[deploy\] prune: containers: Total reclaimed space: 12MB$/m);
  assert.match(result.stdout, /^\[deploy\] prune: images: Total reclaimed space: 3\.4GB$/m);
  assert.match(result.stdout, /Pinned rollback image escowear:rollback-20261213010203-aaaaaaaaaaa2/);
  assert.doesNotMatch(result.stdout, /Deleted|untagged/);
});

test('never prunes volumes, the build cache or the whole system', t => {
  const f = fixture();
  t.after(f.cleanup);
  assert.equal(f.run().status, 0);
  assert.deepEqual(f.prunes(), ['container prune -f', 'image prune -af']);
  for (const call of f.state().calls) {
    assert.doesNotMatch(call, /--volumes|\bvolume\b|\bsystem\b|\bbuilder\b|\s-v\b|--publish|-p \d/, call);
  }
  const source = fs.readFileSync(path.join(ROOT, 'scripts/deploy-prune.sh'), 'utf8')
    .split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(source, /--volumes|volume prune|system prune|builder prune|buildx prune/);
});

test('refuses and prunes nothing unless the live service is running and healthy', t => {
  const cases = [
    [[live({ state: 'exited' })], /is exited, not running/],
    [[live({ state: 'restarting' })], /not running/],
    [[live({ health: 'unhealthy' })], /health is unhealthy/],
    [[live({ health: 'starting' })], /health is starting/],
    [[], /No escowear\/web container/],
    [[live({ project: 'other' })], /not escowear\/web/],
    [[live({ image: 'not-an-id' })], /Unexpected live image ID/],
  ];
  for (const [containers, error] of cases) {
    const f = fixture({ containers });
    t.after(f.cleanup);
    const result = f.run();
    assert.notEqual(result.status, 0, String(error));
    assert.match(result.stderr, error);
    assert.deepEqual(f.prunes(), [], String(error));
  }
  const unreadable = fixture({ fail: ['compose'] });
  t.after(unreadable.cleanup);
  assert.notEqual(unreadable.run().status, 0);
  assert.deepEqual(unreadable.prunes(), []);
});

test('a running service without a healthcheck is enough', t => {
  const f = fixture({ containers: [live({ health: 'none' })] });
  t.after(f.cleanup);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.prunes(), ['container prune -f', 'image prune -af']);
});

test('without a usable rollback image it pins nothing and still prunes', t => {
  for (const previous of [null, 'escowear:rollback-20261212010203-bbbbbbbbbbbb\n']) {
    const f = fixture({ previous });
    t.after(f.cleanup);
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, previous ? /no longer exists; nothing to pin/ : /No saved rollback image; nothing to pin/);
    assert.ok(!f.state().calls.some(c => c.startsWith('create ')));
    assert.deepEqual(f.prunes(), ['container prune -f', 'image prune -af']);
  }
});

test('an invalid saved rollback image is refused before anything is pruned', t => {
  for (const previous of ['escowear:latest\n', 'escowear:rollback-x\n', 'other:rollback-20261213010203-aaaaaaaaaaa2\n',
    `${ROLLBACK} --volumes\n`, `${ROLLBACK}\n${ROLLBACK}\n`, '']) {
    const f = fixture({ previous });
    t.after(f.cleanup);
    const result = f.run();
    assert.notEqual(result.status, 0, JSON.stringify(previous));
    assert.match(result.stderr, /Invalid saved rollback image; nothing pruned/);
    assert.deepEqual(f.prunes(), []);
  }
});

test('a foreign container holding the pin name stops the run before the image prune', t => {
  const f = fixture({ containers: [live(), { id: 'theirs', name: PIN, image: id(12), state: 'running' }] });
  t.after(f.cleanup);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /exists without the escowear\.rollback-pin label; images not pruned/);
  assert.ok(!f.state().calls.some(c => c.startsWith('rm ')));
  assert.deepEqual(f.prunes(), ['container prune -f']);
});

test('a failed pin stops the run before the image prune', t => {
  const f = fixture({ fail: ['create'] });
  t.after(f.cleanup);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Could not pin rollback image/);
  assert.deepEqual(f.prunes(), ['container prune -f']);
});

test('fails when the live container or the rollback image did not survive', t => {
  const stopped = fixture({ after: ['stop-live'] });
  t.after(stopped.cleanup);
  let result = stopped.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Live container changed during prune/);

  const lost = fixture({ after: ['lose-rollback'] });
  t.after(lost.cleanup);
  result = lost.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Rollback image .* is missing after prune/);
});

test('never runs while deploy.sh holds its lock, and takes no arguments', t => {
  const f = fixture();
  t.after(f.cleanup);
  const lock = path.join(f.dir, '.deploy-state/deploy.lock');
  const held = spawnSync('flock', [lock, 'bash', path.join(f.dir, 'scripts/deploy-prune.sh')], { encoding: 'utf8', env: f.env });
  assert.notEqual(held.status, 0);
  assert.match(held.stderr, /A deployment is running; nothing pruned/);
  assert.deepEqual(f.state().calls, []);

  const extra = f.run(['--volumes']);
  assert.notEqual(extra.status, 0);
  assert.match(extra.stderr, /no arguments/);
  assert.deepEqual(f.state().calls, []);
});

test('the Deploy workflow prunes only after a successful real deploy, before the key is removed', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
  const beast = workflow.indexOf('      - name: Run on Beast\n');
  const prune = workflow.indexOf('      - name: Prune Docker on Beast\n');
  const removeKey = workflow.indexOf('      - name: Remove SSH key\n');
  assert.ok(beast > 0 && prune > beast && removeKey > prune, 'Run on Beast → Prune Docker on Beast → Remove SSH key');
  const step = workflow.slice(prune, removeKey);
  assert.match(step, /\n {8}if: success\(\) && github\.event_name == 'workflow_run' && steps\.beast\.outcome == 'success'\n/);
  assert.match(step, /\n {8}continue-on-error: true\n/);
  assert.match(step, /"escowear-deploy@\$HOST" prune \|\| rc=\$\?/);
  assert.match(step, /::warning::/);
  assert.match(step, /GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(step, /::error::|docker|secrets\.BEAST_SSH_PRIVATE_KEY/);
  assert.match(workflow, /deployed: \$\{\{ steps\.beast\.outcome == 'success' \}\}/);
});
