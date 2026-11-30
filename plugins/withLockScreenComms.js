const fs = require('fs');
const path = require('path');
const { withAndroidManifest, withMainApplication, withXcodeProject } = require('@expo/config-plugins');

function withLockScreenComms(config) {
  config = withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    manifest['uses-permission'] = manifest['uses-permission'] || [];
    const addPerm = (name, extra = {}) => {
      if (!manifest['uses-permission'].some((p) => p.$ && p.$['android:name'] === name)) {
        manifest['uses-permission'].push({ $: { 'android:name': name, ...extra } });
      }
    };
    addPerm('android.permission.ACCESS_WIFI_STATE');
    addPerm('android.permission.CHANGE_WIFI_STATE');
    addPerm('android.permission.ACCESS_NETWORK_STATE');
    addPerm('android.permission.CHANGE_NETWORK_STATE');
    addPerm('android.permission.NEARBY_WIFI_DEVICES', { 'android:usesPermissionFlags': 'neverForLocation' });

    const app = manifest.application && manifest.application[0];
    if (app) {
      app.service = app.service || [];
      if (!app.service.some((s) => s.$ && s.$['android:name'] === 'app.notifee.core.ForegroundService')) {
        app.service.push({
          $: {
            'android:name': 'app.notifee.core.ForegroundService',
            'android:foregroundServiceType': 'microphone|mediaPlayback',
            'android:exported': 'false',
          },
        });
      }
    }
    return mod;
  });

  config = withMainApplication(config, (mod) => {
    const srcDir = path.join(mod.modRequest.projectRoot, 'plugins', 'native');
    const dstDir = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'java', 'com', 'xproximity', 'client');
    fs.mkdirSync(dstDir, { recursive: true });
    for (const f of ['MeshNearbyModule.kt', 'MeshNearbyPackage.kt']) {
      if (fs.existsSync(path.join(srcDir, f))) fs.copyFileSync(path.join(srcDir, f), path.join(dstDir, f));
    }
    let contents = mod.modResults.contents;
    if (!contents.includes('MeshNearbyPackage()')) {
      contents = contents.replace('PackageList(this).packages', 'PackageList(this).packages.apply { add(MeshNearbyPackage()) }');
      mod.modResults.contents = contents;
    }
    return mod;
  });

  config = withXcodeProject(config, (mod) => {
    const proj = mod.modResults;
    const projName = mod.modRequest.projectName || 'WorkBand';
    const srcDir = path.join(mod.modRequest.projectRoot, 'plugins', 'native');
    const iosAppDir = path.join(mod.modRequest.platformProjectRoot, projName);
    fs.mkdirSync(iosAppDir, { recursive: true });
    const groupKey = proj.findPBXGroupKey({ name: projName }) || proj.getFirstProject().firstProject.mainGroup;
    for (const f of ['MeshNearbyModule.swift', 'MeshNearbyModule.m']) {
      const src = path.join(srcDir, f);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(iosAppDir, f));
        if (!proj.hasFile(`${projName}/${f}`)) {
          proj.addSourceFile(`${projName}/${f}`, { target: proj.getFirstTarget().uuid }, groupKey);
        }
      }
    }
    try { proj.addFramework('NetworkExtension.framework', { target: proj.getFirstTarget().uuid }); } catch (_) {}
    return mod;
  });

  return config;
}

module.exports = withLockScreenComms;