'use strict';
/**
 * 设备管理器：配置分层、校验、复制/删除的安全性、AVD 保护。
 * 运行：node test/devices-test.js（全部在临时 APPDATA 里，不碰真实数据）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-devices-'));
process.env.APPDATA = tmp;

const store = require('../src/core/store');
const devices = require('../src/core/devices');
const doctor = require('../src/core/doctor');
const layers = require('../src/core/layers');
const { avdNameFor, EmulatorEngine } = require('../src/core/emulator');
const { Runtime } = require('../src/core/engine');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}
const settingsFile = () => JSON.parse(fs.readFileSync(path.join(store.DATA_DIR, 'settings.json'), 'utf8'));

(async () => {
  console.log('\n[设备管理器]');
  let id = '';

  await test('默认设备沿用原来的 AVD 名和设置', () => {
    assert.strictEqual(avdNameFor('34'), 'apkstart');
    assert.strictEqual(avdNameFor('36'), 'apkstart36');
    assert.deepStrictEqual(devices.list().map((d) => d.id), ['default']);
  });

  await test('新建设备带模板规格、沿用 Android 版本，不改动默认设备', () => {
    store.saveSettings({ engine: { androidApi: '36', renderSize: '540x960', badGpu: '' } });
    id = devices.create({ name: 'P9', preset: 'pixel9pro' });
    const d = devices.list().find((x) => x.id === id);
    assert.strictEqual(d.engine.renderSize, '1280x2856');
    assert.strictEqual(d.engine.androidApi, '36');
    assert.strictEqual(d.engine.fps, 120);
    assert.strictEqual(store.getSettings().engine.renderSize, '540x960');
  });

  await test('切换后读到该设备的值，AVD 名独立', () => {
    store.setActiveDevice(id);
    assert.strictEqual(store.getSettings().engine.renderSize, '1280x2856');
    assert.strictEqual(avdNameFor('34'), `apkstart-${id}`);
    assert.strictEqual(avdNameFor('36'), `apkstart-${id}36`);
  });

  await test('设置页保存：设备项写进设备 config，通用项写进 settings.json', () => {
    store.saveSettings({ engine: { renderSize: '720x1280', audio: false }, activeDevice: 'default' });
    assert.strictEqual(store.readDevice(id).engine.renderSize, '720x1280');
    assert.strictEqual(settingsFile().engine.renderSize, '540x960');
    assert.strictEqual(settingsFile().engine.audio, false);
    assert.strictEqual(settingsFile().activeDevice, id, '保存设置不能顺手换设备');
  });

  await test('保存非当前设备只影响它自己', () => {
    devices.save('default', { name: 'Main', engine: { fps: 90 } });
    assert.strictEqual(settingsFile().engine.fps, 90);
    assert.strictEqual(store.getSettings().engine.fps, 120);
  });

  await test('非法值被拒绝或收敛', () => {
    assert.throws(() => devices.save(id, { engine: { renderSize: '1x1; rm' } }));
    assert.throws(() => devices.save(id, { engine: { fps: 1000 } }));
    assert.throws(() => devices.save(id, { engine: { androidApi: '99' } }));
    const s = devices.sanitizeSpec({ cores: 99, memoryMB: 0, lcdDensity: 9999 }, {}, { cores: 8, totalMB: 16384 });
    assert.strictEqual(s.engine.cores, 7);
    assert.strictEqual(s.engine.autoMemory, false);
    assert.strictEqual(s.engine.lcdDensity, 640);
  });

  await test('伪造的设备 id 进不了文件路径', () => {
    for (const bad of ['../x', 'dev..', 'DEV00000000', '']) {
      assert.throws(() => store.readDevice(bad));
      assert.throws(() => devices.remove(bad, { avdHome: tmp }));
      assert.throws(() => store.setActiveDevice(bad));
    }
  });

  await test('厂商/型号进 shell 前去掉引号等字符', () => {
    devices.save(id, { manufacturer: "x'; reboot #", model: 'Pixel 9 Pro' });
    assert.strictEqual(devices.guestName(id), 'x reboot Pixel 9 Pro');
  });

  await test('DPI 与「软件渲染」进入开机参数', () => {
    devices.save(id, { engine: { lcdDensity: 480, gpuMode: 'software' } });
    const host = { cores: 8, totalMB: 16384, freeMB: 12000, tmp };
    const profile = doctor.autoProfile({
      settings: store.getSettings(), accel: { ok: true }, emulatorVersion: '35.1.0', diskMB: 100000, host,
    });
    assert.strictEqual(profile.lcd.dpi, 480);
    assert.ok(/swiftshader/.test(profile.gpu), profile.gpu);
  });

  await test('非 60Hz 时传 -vsync-rate', () => {
    const engine = new EmulatorEngine(path.join(__dirname, '..'));
    const args = engine.buildArgs({});
    assert.strictEqual(args[args.indexOf('-vsync-rate') + 1], '120');
  });

  const avdHome = path.join(tmp, 'avd');
  const sourceDir = path.join(avdHome, `apkstart-${id}.avd`);
  fs.mkdirSync(path.join(sourceDir, 'snapshots'), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, 'hardware-qemu.ini.lock'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'userdata-qemu.img'), 'data');

  await test('磁盘不够时不复制', async () => {
    await assert.rejects(devices.clone(id, { avdHome, freeMB: 1 }), /NOT_ENOUGH_SPACE/);
  });

  let copy = '';
  await test('复制带走数据盘和规格，不带快照和锁', async () => {
    copy = await devices.clone(id, { name: 'Copy', avdHome });
    const dir = path.join(avdHome, `apkstart-${copy}.avd`);
    assert.deepStrictEqual(fs.readdirSync(dir), ['userdata-qemu.img']);
    assert.strictEqual(store.readDevice(copy).engine.lcdDensity, 480);
    assert.strictEqual(store.readDevice(copy).name, 'Copy');
  });

  await test('清理缓存不会删任何设备的 AVD', () => {
    const root = tmp;
    fs.mkdirSync(path.join(avdHome, 'apkstart-houdini.avd'), { recursive: true });
    const doomed = layers.analyze(root, { keepAvd: 'apkstart.avd' }).candidates.map((c) => path.basename(c.path));
    assert.ok(doomed.includes('apkstart-houdini.avd'));
    assert.ok(!doomed.some((n) => /apkstart-dev/.test(n)), doomed.join(','));
  });

  await test('默认设备和当前设备不能删', () => {
    assert.throws(() => devices.remove('default', { avdHome }), /DEFAULT/);
    assert.throws(() => devices.remove(id, { avdHome }), /ACTIVE/);
  });

  await test('删除只清掉这一台', () => {
    devices.remove(copy, { avdHome });
    assert.ok(!fs.existsSync(path.join(avdHome, `apkstart-${copy}.avd`)));
    assert.ok(fs.existsSync(sourceDir));
    assert.strictEqual(devices.list().length, 2);
  });

  await test('设备操作期间独占；关不掉机器就不执行', async () => {
    const rt = new Runtime(path.join(__dirname, '..'));
    let release;
    const first = rt.deviceOp(() => new Promise((r) => { release = r; }), { stop: false });
    await assert.rejects(rt.deviceOp(() => {}, { stop: false }), /DEVICE_BUSY/);
    release();
    await first;
    let ran = false;
    rt.stop = async () => true;
    rt.adoptExisting = async () => null;
    rt.emulator.isDeviceRunning = async () => true;
    await assert.rejects(rt.deviceOp(() => { ran = true; }), /DEVICE_STILL_RUNNING/);
    assert.strictEqual(ran, false);
    rt.dispose();
  });

  await test('当前设备配置丢失时退回默认设备', () => {
    fs.rmSync(path.join(store.DEVICES_DIR, id), { recursive: true, force: true });
    assert.strictEqual(store.getSettings().activeDevice, 'default');
    assert.strictEqual(avdNameFor('34'), 'apkstart');
  });

  console.log(`结果：${passed} 通过，0 失败`);
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => {
  console.error(`  ✗ ${e.stack || e.message}`);
  process.exit(1);
});
