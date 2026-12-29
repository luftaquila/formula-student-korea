import { BASE_URL, getAuthCookie } from "./auth.mjs";

export function createInspectionQueue(type, {
  baseUrl = `${BASE_URL}/competition/api/v1/queue`,
  manager = getAuthCookie("operationsManager"),
  operator = getAuthCookie("operationsOperator"),
} = {}) {
  const waiting = new Set();
  const entered = new Map();
  let expansion;

  async function request(path, { method = "GET", cookie = operator, body, status = 200 } = {}) {
    const response = await fetch(`${baseUrl}/admin/${path}`, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(body),
    });
    if (response.status !== status) throw new Error(`${method} ${path} returned ${response.status}`);
    return method === "GET" ? response.json() : response.status;
  }

  const entries = () => request(`inspection/${type}`);
  const booths = () => request(`booths/${type}`);
  const setCount = count => request(`booths/${type}/config`, {
    method: "PATCH", cookie: manager, body: { count },
  });

  async function ensureBooths(count) {
    const original = (await booths()).length;
    if (original >= count) return;
    await setCount(count);
    expansion = { original: expansion?.original ?? original, count };
  }

  function registered(num, status) {
    if (status !== 201) throw new Error(`register/${type} returned ${status}`);
    waiting.add(num);
  }

  async function register(num, phone = "01000000000") {
    const status = await request(`register/${type}`, { method: "POST", cookie: manager, status: 201, body: { num, phone } });
    registered(num, status);
  }

  async function enter(num, booth = 1) {
    if (!waiting.has(num)) throw new Error(`No registration for ${type} team ${num} in this scenario`);
    await request(`booths/${type}/${booth}/enter`, { method: "POST", body: { num } });
    waiting.delete(num);
    entered.set(booth, num);
  }

  async function exit(booth = 1, { cleanup = false } = {}) {
    if (!entered.has(booth)) throw new Error(`No entry for ${type} booth ${booth} in this scenario`);
    const current = (await booths()).find(row => row.booth_num === booth);
    if (current?.occupied_by === entered.get(booth)) {
      const { occupied_by, entered_at } = current;
      await request(`booths/${type}/${booth}/exit`, { method: "POST", body: { occupied_by, entered_at } });
    } else if (!cleanup) {
      throw new Error(`Team changed in ${type} booth ${booth}`);
    }
    entered.delete(booth);
  }

  async function cleanup() {
    // The UI may have moved or canceled one of our registrations.
    if (waiting.size) {
      for (const { booth_num, occupied_by } of await booths()) {
        if (waiting.delete(occupied_by)) entered.set(booth_num, occupied_by);
      }
    }
    for (const booth of entered.keys()) await exit(booth, { cleanup: true });
    if (waiting.size) {
      // Cancel without fabricating an inspection history or commandeering a booth.
      for (const { num } of await entries()) {
        if (waiting.has(num)) await request(`cancel/${type}`, { method: "POST", body: { num } });
      }
      for (const { inspection, num } of await request("penalties")) {
        if (inspection === type && waiting.has(num)) {
          await request(`penalties/${type}/${num}`, { method: "DELETE" });
        }
      }
      waiting.clear();
    }
    if (expansion) {
      const current = await booths();
      if (current.length === expansion.count && current.slice(expansion.original).every(row => row.occupied_by === null)) {
        await setCount(expansion.original);
      }
      expansion = undefined;
    }
  }

  return { booths, entries, ensureBooths, register, registered, enter, exit, cleanup };
}
