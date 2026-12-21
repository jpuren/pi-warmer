// Pi-hole version analysis: "update available" per instance and version
// mismatches within a cluster. Read-only; uses GET /api/info/version, whose
// `remote` fields come from Pi-hole's own (daily) update checker.

const COMPONENTS = [
  ['core', 'Core'],
  ['web', 'Web'],
  ['ftl', 'FTL'],
];

// "v6.1.2" -> [6, 1, 2]; "2025.03.0" -> [2025, 3, 0]; null for things like "nightly".
function parts(v) {
  const m = String(v ?? '').trim().replace(/^v/i, '').match(/^\d+(\.\d+)*/);
  return m ? m[0].split('.').map(Number) : null;
}

export function compareVersions(a, b) {
  const pa = parts(a), pb = parts(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

// Raw /api/info/version body -> summary used by the UI.
export function analyseVersion(raw) {
  const v = raw?.version || {};
  const out = { updates: [], updateAvailable: false };
  for (const [key, label] of COMPONENTS) {
    const local = v[key]?.local?.version || null;
    const remote = v[key]?.remote?.version || null;
    const branch = v[key]?.local?.branch || null;
    // Only release (master) branches are compared; dev branches are the user's choice.
    const update = !!(local && remote && (!branch || branch === 'master') && compareVersions(local, remote) < 0);
    out[key] = { label, local, remote, branch, update };
  }
  const dl = typeof v.docker?.local === 'string' ? v.docker.local : null;
  if (dl) {
    // Docker installs update by pulling a new image, so the image tag is what matters.
    const dr = typeof v.docker?.remote === 'string' ? v.docker.remote : null;
    out.docker = { local: dl, remote: dr, update: !!(dr && compareVersions(dl, dr) < 0) };
    if (out.docker.update) out.updates.push(`Docker image ${dl} → ${dr}`);
  } else {
    out.docker = null;
    for (const [key] of COMPONENTS) {
      const c = out[key];
      if (c.update) out.updates.push(`${c.label} ${c.local} → ${c.remote}`);
    }
  }
  out.updateAvailable = out.updates.length > 0;
  return out;
}

// Members of one cluster -> which components run different versions.
export function clusterVersions(members) {
  const known = members.filter((m) => m.version);
  const mixed = [];
  const keys = known.some((m) => m.version.docker) ? [['docker', 'Docker image'], ...COMPONENTS] : COMPONENTS;
  for (const [key, label] of keys) {
    const byVer = new Map();
    for (const m of known) {
      const ver = key === 'docker' ? m.version.docker?.local : m.version[key]?.local;
      if (!ver) continue;
      if (!byVer.has(ver)) byVer.set(ver, []);
      byVer.get(ver).push(m.name);
    }
    if (byVer.size > 1) mixed.push({ component: label, versions: Object.fromEntries(byVer) });
  }
  return {
    mixed,
    updates: known.filter((m) => m.version.updateAvailable).map((m) => m.name),
  };
}
