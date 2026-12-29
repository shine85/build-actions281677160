const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');

const repo = path.resolve(__dirname, '..');
const temporary = path.join(repo, 'tmp');
fs.mkdirSync(temporary, { recursive: true });
const suite = fs.mkdtempSync(path.join(temporary, 'immortalwrt-plugins-test-'));
after(() => {
  const resolved = fs.realpathSync(suite);
  assert.ok(resolved.startsWith(fs.realpathSync(temporary) + path.sep));
  fs.rmSync(resolved, { recursive: true });
});
let sequence = 0;
const kucat = ['luci-theme-kucat', 'luci-app-kucat-config', 'luci-i18n-kucat-config-zh-cn'];
const lines = packages => packages.map(name => 'CONFIG_PACKAGE_' + name + '=y').join('\n') + '\n';

function fixture({ metadata = [
  'Package: luci-app-ssr-plus', 'Package: luci-app-homeproxy',
  'Package: luci-app-msd_lite', 'Package: luci-theme-argon',
].join('\n') + '\n' } = {}) {
  const root = path.join(suite, String(++sequence));
  const home = path.join(root, 'openwrt');
  const seed = path.join(root, 'build/Immortalwrt/seed/x86_64');
  fs.mkdirSync(path.dirname(seed), { recursive: true });
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(home, 'tmp'));
  if (metadata !== null) fs.writeFileSync(path.join(home, 'tmp/.packageinfo'), metadata);
  const acl = path.join(home, 'package/luci-theme-kucat/root/usr/share/rpcd/acl.d/luci-theme-kucat.json');
  fs.mkdirSync(path.dirname(acl), { recursive: true });
  fs.writeFileSync(acl, '{"luci-theme-kucat":{"read":{"uci":["kucat"]}}}\n');
  fs.writeFileSync(seed, lines(['luci-app-frpc', 'luci-app-homeproxy', 'luci-app-kucat-config']));
  fs.writeFileSync(path.join(home, '.config'), lines(['luci-app-frpc', 'luci-app-homeproxy']));
  const output = path.join(root, 'config.txt');
  fs.writeFileSync(output, 'previous-seed\n');
  return { root, home, seed, output, acl, env: { GITHUB_WORKSPACE: root, HOME_PATH: home, FOLDER_NAME: 'Immortalwrt', CONFIG_FILE: 'x86_64', CONFIG_TXT: output } };
}

function invoke(f, options = {}) {
  return require('../tools/immortalwrt-plugins.cjs').ensurePlugins({ env: f.env, ...options });
}

test('请求的插件被 defconfig 取消时明确失败，不能写回缺包 seed', () => {
  const f = fixture();
  const original = fs.readFileSync(f.seed);
  const run = (file) => {
    assert.equal(file, 'make');
    fs.writeFileSync(path.join(f.home, '.config'), lines([...kucat, 'luci-app-homeproxy']));
    return { status: 0 };
  };
  assert.throws(() => invoke(f, { updateSeed: true, run }), /luci-app-frpc/);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
  assert.deepEqual(fs.readFileSync(f.seed), original);
});

test('补回 kucat 后重新解析配置，生成 seed 保留用户的显式插件请求', () => {
  const f = fixture();
  let calls = 0;
  const run = (file, args, options) => {
    assert.equal(options.cwd, f.home);
    calls++;
    if (file === 'make') {
      assert.deepEqual(args, ['defconfig']);
      const config = fs.readFileSync(path.join(f.home, '.config'), 'utf8');
      for (const name of kucat) assert.ok(config.includes('CONFIG_PACKAGE_' + name + '=y'));
      return { status: 0 };
    }
    assert.equal(file, 'bash');
    assert.equal(path.basename(args[0]), 'diffconfig.sh');
    // diffconfig 会省略已变成依赖的插件，用户的请求仍须保留。
    return { status: 0, stdout: 'CONFIG_TARGET_x86=y\n' };
  };
  const result = invoke(f, { updateSeed: true, run });
  assert.equal(calls, 2);
  for (const name of [...kucat, 'luci-app-frpc', 'luci-app-homeproxy']) {
    assert.ok(result.includes(name));
    assert.ok(fs.readFileSync(f.output, 'utf8').includes('CONFIG_PACKAGE_' + name + '=y'));
  }
});

test('编译阶段不写回 seed，损坏的 operates 副本不能掩盖仓库原始请求', () => {
  const f = fixture();
  f.env.MYCONFIG_FILE = path.join(f.root, 'already-modified-seed');
  fs.writeFileSync(f.env.MYCONFIG_FILE, lines(kucat));
  assert.throws(() => invoke(f, { run: () => {
    fs.writeFileSync(path.join(f.home, '.config'), lines(kucat));
    return { status: 0 };
  } }), /luci-app-frpc.*luci-app-homeproxy/);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
});

test('defconfig 或 diffconfig 失败时终止，保留原输出', () => {
  for (const failed of ['make', 'bash']) {
    const f = fixture();
    assert.throws(() => invoke(f, { updateSeed: true, run: file => ({ status: file === failed ? 42 : 0, stdout: '', stderr: 'underlying failure detail' }) }), /失败[\s\S]*underlying failure detail/);
    assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
  }
});

test('在构建之前修复上游 kucat ACL 的多余括号，保留原权限且重复执行无变化', () => {
  const f = fixture();
  fs.copyFileSync(path.join(__dirname, 'fixtures/kucat-acl.invalid.json'), f.acl);
  const original = fs.readFileSync(f.acl, 'utf8');
  assert.throws(() => JSON.parse(original), SyntaxError);
  const run = () => {
    const acl = JSON.parse(fs.readFileSync(f.acl, 'utf8'));
    assert.deepEqual(acl['luci-theme-kucat'].read.uci, ['kucat']);
    assert.deepEqual(acl['luci-theme-kucat'].write.uci, ['kucat']);
    assert.deepEqual(acl['luci-theme-kucat'].read.file['/usr/libexec/rpcd/luci.kucatget'], ['exec']);
    return { status: 0 };
  };
  invoke(f, { run });
  const repaired = fs.readFileSync(f.acl, 'utf8');
  assert.equal(repaired.length, original.length - 2);
  invoke(f, { run });
  assert.equal(fs.readFileSync(f.acl, 'utf8'), repaired);
});

test('双配置只请求实际选中的应用和主题，不把 qmodem 或 Kconfig 子选项列为插件', () => {
  const { requestedPlugins } = require('../tools/immortalwrt-plugins.cjs');
  for (const name of ['x86_64', 'x86_64_250']) {
    const seed = fs.readFileSync(path.join(repo, 'build/Immortalwrt/seed', name), 'utf8');
    assert.doesNotMatch(seed, /^CONFIG_PACKAGE_luci-app-qmodem(?:-next)?=[ym]\r?$/m);
    assert.doesNotMatch(seed, /^CONFIG_PACKAGE_(?:luci-app-ssr-plus(?:_\S+)?|shadowsocks-libev-\S+|shadowsocks-rust-sslocal)=[ym]\r?$/m, name);
    assert.doesNotMatch(seed, /^CONFIG_PACKAGE_(?:6in4|6rd|6to4|ipv6helper|kmod-sit|kmod-iptunnel4?)=[ym]\r?$/m, name);
    assert.doesNotMatch(seed, /^CONFIG_PACKAGE_libpci=[ym]\r?$/m, name);
    assert.match(seed, /^CONFIG_PACKAGE_resolveip=y\r?$/m, name);
    assert.match(seed, /^CONFIG_PACKAGE_openssh-sftp-server=y\r?$/m, name);
    assert.match(seed, /^CONFIG_PACKAGE_sing-box=y\r?$/m, name);
    assert.match(seed, /^CONFIG_PACKAGE_mihomo-meta=y\r?$/m, name);
    assert.deepEqual(requestedPlugins(seed, new Set(['luci-app-ssr-plus'])), [
      'luci-app-autoreboot', 'luci-app-frpc', 'luci-app-homeproxy', 'luci-app-kucat-config', 'luci-app-nikki',
      'luci-i18n-kucat-config-zh-cn', 'luci-theme-argon', 'luci-theme-kucat',
    ], name);
  }
});

test('x86_64 每次 defconfig 都按依赖重算 libpci，且不将结果固化进共享 seed', () => {
  for (const updateSeed of [true, false]) {
    for (const snmpEnabled of [true, false]) {
      const f = fixture();
      const configPath = path.join(f.home, '.config');
      const consumer = snmpEnabled ? 'snmpd' : 'luci-app-obsolete';
      fs.appendFileSync(configPath, lines(['libpci', consumer]));
      let defconfigs = 0;
      const run = (file, args) => {
        const content = fs.readFileSync(configPath, 'utf8');
        if (file !== 'make') {
          assert.equal(file, 'bash');
          return { status: 0, stdout: content };
        }
        assert.deepEqual(args, ['defconfig']);
        defconfigs++;
        assert.match(content, /^# CONFIG_PACKAGE_libpci is not set$/m);
        if (content.includes(lines([consumer]))) {
          fs.writeFileSync(configPath, content.replace(
            '# CONFIG_PACKAGE_libpci is not set',
            'CONFIG_PACKAGE_libpci=y',
          ));
        }
        return { status: 0 };
      };
      invoke(f, { updateSeed, run });
      assert.equal(defconfigs, snmpEnabled ? 1 : 2);
      assert.equal(/^CONFIG_PACKAGE_libpci=y\r?$/m.test(fs.readFileSync(configPath, 'utf8')), snmpEnabled);
      const output = fs.readFileSync(f.output, 'utf8');
      if (updateSeed) {
        assert.doesNotMatch(output, /CONFIG_PACKAGE_libpci/);
        if (snmpEnabled) assert.match(output, /^CONFIG_PACKAGE_snmpd=y$/m);
      } else {
        assert.equal(output, 'previous-seed\n');
      }
    }
  }
});

test('250 配置保持原有 libpci 选择，不应用 6 网段规则', () => {
  const f = fixture();
  f.env.CONFIG_FILE = 'x86_64_250';
  fs.copyFileSync(f.seed, f.seed + '_250');
  const configPath = path.join(f.home, '.config');
  fs.appendFileSync(configPath, lines(['libpci']));
  invoke(f, { updateSeed: true, run: file => {
    const content = fs.readFileSync(configPath, 'utf8');
    assert.match(content, /^CONFIG_PACKAGE_libpci=y$/m);
    return file === 'make' ? { status: 0 } : { status: 0, stdout: content };
  } });
  assert.match(fs.readFileSync(f.output, 'utf8'), /^CONFIG_PACKAGE_libpci=y$/m);
});

test('包清单缺失或不含应用和主题时停止核验，不能回写 seed', () => {
  for (const metadata of [null, '', 'Package: luci-base\nPackage: luci-i18n-base-zh-cn\n']) {
    const f = fixture({ metadata });
    const run = file => { assert.equal(file, 'make'); return { status: 0 }; };
    assert.throws(() => invoke(f, { updateSeed: true, run }), /\.packageinfo/);
    assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
  }
});

test('带下划线的独立插件从 feed 消失时不能静默丢弃请求', () => {
  const f = fixture({ metadata: 'Package: luci-app-ssr-plus\r\nPackage: luci-theme-argon\r\n' });
  fs.appendFileSync(f.seed, lines(['luci-app-msd_lite', 'luci-app-ssr-plus_INCLUDE_Shadowsocks_Libev_Client']));
  const run = () => ({ status: 0, stdout: 'CONFIG_TARGET_x86=y\n' });
  assert.throws(() => invoke(f, { updateSeed: true, run }), /请求的插件未进入最终配置: luci-app-msd_lite$/);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
});

test('两阶段允许 defconfig 移除旧子选项，回写时只保留 diffconfig 输出的子选项', () => {
  const obsolete = 'luci-app-ssr-plus_INCLUDE_Shadowsocks_Libev_Client';
  const active = 'luci-app-homeproxy_INCLUDE_Test';
  for (const updateSeed of [true, false]) {
    const f = fixture();
    fs.appendFileSync(f.seed, lines([obsolete, active, 'luci-theme-argon']));
    fs.appendFileSync(path.join(f.home, '.config'), lines([active, 'luci-theme-argon']));
    const run = file => file === 'make' ? { status: 0 } : { status: 0, stdout: lines([active]) };
    const result = invoke(f, { updateSeed, run });
    assert.ok(result.includes('luci-theme-argon'));
    assert.ok(!result.includes(obsolete) && !result.includes(active));
    const output = fs.readFileSync(f.output, 'utf8');
    if (updateSeed) {
      assert.ok(!output.includes(obsolete));
      assert.ok(output.includes(lines([active])));
      assert.ok(output.includes(lines(['luci-theme-argon'])));
    } else {
      assert.equal(output, 'previous-seed\n');
    }
  }
});

test('luci-lib-ipkg 以包或模块形式被 defconfig 默认选中都会清除，回写 seed 继续禁用', () => {
  for (const state of ['y', 'm']) {
    const f = fixture();
    let makes = 0;
    const run = (file, args) => {
      if (file !== 'make') return { status: 0, stdout: 'CONFIG_TARGET_x86=y\n' };
      assert.deepEqual(args, ['defconfig']);
      makes++;
      const configPath = path.join(f.home, '.config');
      const config = fs.readFileSync(configPath, 'utf8');
      assert.match(config, /^# CONFIG_PACKAGE_luci-lib-ipkg is not set$/m);
      if (makes === 1) fs.writeFileSync(configPath, config + `CONFIG_PACKAGE_luci-lib-ipkg=${state}\n`);
      else assert.doesNotMatch(config, /^CONFIG_PACKAGE_luci-lib-ipkg=[ym]/m);
      return { status: 0 };
    };
    invoke(f, { updateSeed: true, run });
    assert.equal(makes, 2);
    assert.match(fs.readFileSync(path.join(f.home, '.config'), 'utf8'), /^# CONFIG_PACKAGE_luci-lib-ipkg is not set$/m);
    assert.match(fs.readFileSync(f.output, 'utf8'), /^# CONFIG_PACKAGE_luci-lib-ipkg is not set$/m);
  }
});

test('编译阶段也会清除 defconfig 默认选中的 luci-lib-ipkg，但不改写原 seed', () => {
  const f = fixture();
  let makes = 0;
  const run = file => {
    if (file !== 'make') return { status: 0 };
    makes++;
    const configPath = path.join(f.home, '.config');
    const config = fs.readFileSync(configPath, 'utf8');
    if (makes === 1) fs.writeFileSync(configPath, config + 'CONFIG_PACKAGE_luci-lib-ipkg=y\n');
    else assert.doesNotMatch(config, /^CONFIG_PACKAGE_luci-lib-ipkg=y/m);
    return { status: 0 };
  };
  invoke(f, { run });
  assert.equal(makes, 2);
  assert.match(fs.readFileSync(path.join(f.home, '.config'), 'utf8'), /^# CONFIG_PACKAGE_luci-lib-ipkg is not set$/m);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
});

test('luci-lib-ipkg 若在第二轮 defconfig 仍被选中则硬失败', () => {
  const f = fixture();
  let makes = 0;
  const run = file => {
    if (file !== 'make') return { status: 0 };
    makes++;
    const configPath = path.join(f.home, '.config');
    fs.appendFileSync(configPath, 'CONFIG_PACKAGE_luci-lib-ipkg=y\n');
    return { status: 0 };
  };
  assert.throws(() => invoke(f, { updateSeed: true, run }), /禁止的包进入最终配置: luci-lib-ipkg/);
  assert.equal(makes, 2);
});

test('luci-lib-ipkg 若在第二轮 defconfig 仍以模块形式选中则硬失败', () => {
  const f = fixture();
  let makes = 0;
  const run = file => {
    if (file !== 'make') return { status: 0 };
    makes++;
    const configPath = path.join(f.home, '.config');
    fs.appendFileSync(configPath, makes === 1
      ? 'CONFIG_PACKAGE_luci-lib-ipkg=y\n'
      : 'CONFIG_PACKAGE_luci-lib-ipkg=m\n');
    return { status: 0 };
  };
  assert.throws(() => invoke(f, { run }), /禁止的包进入最终配置: luci-lib-ipkg/);
  assert.equal(makes, 2);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
});

test('即使同名主题子选项存在，缺少请求的 Argon 主题也必须阻止回写', () => {
  const f = fixture();
  fs.appendFileSync(f.seed, lines(['luci-theme-argon']));
  fs.appendFileSync(path.join(f.home, '.config'), lines(['luci-theme-argon_INCLUDE_Test']));
  assert.throws(() => invoke(f, { updateSeed: true, run: () => ({ status: 0 }) }), /请求的插件未进入最终配置: luci-theme-argon$/);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
});

test('带下划线的独立插件仍须核验，缺包失败，选中时回写原包名', () => {
  const f = fixture();
  const plugin = 'luci-app-msd_lite';
  const run = file => file === 'make' ? { status: 0 } : { status: 0, stdout: 'CONFIG_TARGET_x86=y\n' };
  fs.appendFileSync(f.seed, lines([plugin]));
  assert.throws(() => invoke(f, { updateSeed: true, run }), /请求的插件未进入最终配置: luci-app-msd_lite$/);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'previous-seed\n');
  fs.appendFileSync(path.join(f.home, '.config'), lines([plugin]));
  invoke(f, { updateSeed: true, run });
  assert.ok(fs.readFileSync(f.output, 'utf8').includes(lines([plugin])));
});

test('未请求的下划线包以模块形式被反复选中时也必须拒绝', () => {
  const f = fixture();
  const run = () => {
    fs.appendFileSync(path.join(f.home, '.config'), 'CONFIG_PACKAGE_luci-app-msd_lite=m\n');
    return { status: 0 };
  };
  assert.throws(() => invoke(f, { run }), /未请求的插件进入最终配置: luci-app-msd_lite$/);
});

test('defconfig 自动勾上的 luci-app 必须关掉，不能编进固件', () => {
  const f = fixture();
  let makes = 0;
  const run = (file) => {
    if (file !== 'make') return { status: 0 };
    makes++;
    const configPath = path.join(f.home, '.config');
    const config = fs.readFileSync(configPath, 'utf8');
    if (makes === 1) {
      fs.writeFileSync(configPath, config + lines(['luci-app-qmodem-next', 'luci-i18n-qmodem-next-zh_Hans', 'luci-app-firewall']));
      return { status: 0 };
    }
    assert.match(config, /# CONFIG_PACKAGE_luci-app-qmodem-next is not set/);
    assert.match(config, /# CONFIG_PACKAGE_luci-i18n-qmodem-next-zh_Hans is not set/);
    assert.doesNotMatch(config, /^CONFIG_PACKAGE_luci-app-qmodem-next=y/m);
    fs.writeFileSync(configPath, config.replace('# CONFIG_PACKAGE_luci-app-firewall is not set', 'CONFIG_PACKAGE_luci-app-firewall=y'));
    return { status: 0 };
  };
  const result = invoke(f, { run });
  assert.equal(makes, 2);
  assert.ok(!result.includes('luci-app-qmodem-next'));
  const final = fs.readFileSync(path.join(f.home, '.config'), 'utf8');
  assert.match(final, /^CONFIG_PACKAGE_luci-app-firewall=y/m);
  assert.doesNotMatch(final, /^CONFIG_PACKAGE_luci-app-qmodem-next=y/m);
});

test('两份正式 seed 都显式禁用 luci-lib-ipkg', () => {
  for (const name of ['x86_64', 'x86_64_250']) {
    const seed = fs.readFileSync(path.join(repo, 'build/Immortalwrt/seed', name), 'utf8');
    assert.match(seed, /^# CONFIG_PACKAGE_luci-lib-ipkg is not set\r?$/m, name);
    assert.doesNotMatch(seed, /^CONFIG_PACKAGE_luci-lib-ipkg=[ym]\r?$/m, name);
  }
});

test('第二轮 defconfig 仍勾上未请求插件时必须失败', () => {
  const f = fixture();
  let makes = 0;
  const run = () => {
    makes++;
    const configPath = path.join(f.home, '.config');
    const config = fs.readFileSync(configPath, 'utf8');
    fs.writeFileSync(configPath, config + lines(['luci-app-qmodem-next', ...kucat, 'luci-app-frpc', 'luci-app-homeproxy']));
    return { status: 0 };
  };
  assert.throws(() => invoke(f, { run }), /未请求的插件|qmodem-next/);
  assert.equal(makes, 2);
});

test('合法 ACL 保持原样，未知损坏不能被当作已知上游问题自动改写', () => {
  const f = fixture();
  const original = fs.readFileSync(f.acl, 'utf8');
  invoke(f, { run: () => ({ status: 0 }) });
  assert.equal(fs.readFileSync(f.acl, 'utf8'), original);
  const malformed = '{"unexpected":true}}\n';
  fs.writeFileSync(f.acl, malformed);
  assert.throws(() => invoke(f, { run: () => ({ status: 0 }) }), /kucat.*ACL/);
  assert.equal(fs.readFileSync(f.acl, 'utf8'), malformed);
});

test('defconfig 带入的 ssr-plus 子选项不算独立插件，核验放行不报错', () => {
  const f = fixture();
  let makes = 0;
  const run = (file) => {
    if (file !== 'make') return { status: 0 };
    makes++;
    const configPath = path.join(f.home, '.config');
    const config = fs.readFileSync(configPath, 'utf8');
    // 父包未显式选中，只有随父包带入、defconfig 无法单独关闭的 Kconfig 子选项残留
    fs.writeFileSync(configPath, config + lines([
      'luci-app-ssr-plus_INCLUDE_Xray',
      'luci-app-ssr-plus_Nftables_Transparent_Proxy',
      'luci-app-frpc', 'luci-app-homeproxy',
    ]));
    return { status: 0 };
  };
  const result = invoke(f, { run });
  assert.equal(makes, 1); // 子选项被忽略，无未请求的独立包需要第二轮清理
  assert.ok(!result.some(name => name.includes('_')));
  for (const name of [...kucat, 'luci-app-frpc', 'luci-app-homeproxy']) assert.ok(result.includes(name));
});
