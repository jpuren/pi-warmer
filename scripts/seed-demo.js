// Registers the mock Pi-hole fleet (npm run mock) in pi-warmer's database.
// Safe to re-run: each step is skipped if its data already exists.
import { Instances, Clusters, Sites } from '../src/store.js';

const base = Number(process.env.MOCK_PORT || 8081);
const password = process.env.MOCK_PASSWORD ?? 'mock';
const dnsBase = Number(process.env.MOCK_DNS_PORT || 5301); // mock node i answers DNS on dnsBase + i

if (!Instances.list().length) {
  const names = ['core-alpha', 'core-beta', 'core-gamma', 'lab-delta', 'lab-epsilon'];
  const ids = names.map((name, i) => Instances.create({ name, url: `http://localhost:${base + i}`, password, dns_host: '127.0.0.1', dns_port: dnsBase + i }).id);
  Clusters.save(null, {
    name: 'Home Core', color: '#00f0ff', sync_mode: 'manual', sync_interval: 5,
    master_id: ids[0], slave_ids: [ids[1], ids[2]],
  });
  Clusters.save(null, {
    name: 'Lab', color: '#ff2bd6', sync_mode: 'auto', sync_interval: 2,
    master_id: ids[3], slave_ids: [ids[4]],
  });
  console.log(`Seeded ${ids.length} mock instances in 2 clusters.`);
}

if (!Sites.list().length) {
  // 10.20.1.0/24 and the cloud VPC are left unmapped on purpose so they show up as "discovered".
  Sites.save(null, { name: 'Home', kind: 'lan', subnets: ['192.168.1.0/24', 'fd00:1::/64'] });
  Sites.save(null, { name: 'Home Wi-Fi', kind: 'wifi', subnets: ['192.168.10.0/24'] });
  Sites.save(null, { name: 'IoT VLAN', kind: 'iot', subnets: ['192.168.20.0/24'] });
  Sites.save(null, { name: 'Guest', kind: 'guest', subnets: ['192.168.50.0/24'] });
  Sites.save(null, { name: 'WireGuard', kind: 'vpn', subnets: ['10.8.0.0/24'] });
  Sites.save(null, { name: 'Branch office', kind: 'offsite', subnets: ['10.20.0.0/24'] });
  console.log('Seeded demo sites.');
}

// Home sites are served by Home Core; the VPN and branch office by Lab.
const byName = Object.fromEntries(Clusters.list().map((c) => [c.name, c.id]));
let linked = 0;
for (const site of Sites.list()) {
  if (site.cluster_id) continue;
  const cluster = ['WireGuard', 'Branch office'].includes(site.name) ? byName.Lab : byName['Home Core'];
  if (cluster) { Sites.save(site.id, { cluster_id: cluster }); linked++; }
}
if (linked) console.log(`Linked ${linked} demo sites to clusters.`);
