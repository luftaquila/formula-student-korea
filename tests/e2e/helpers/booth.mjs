import { BASE_URL, getAuthCookie } from "./auth.mjs";

export async function exitCurrentBooth(type, boothNum, expectedTeam) {
  const url = `${BASE_URL}/competition/api/v1/queue/admin/booths/${type}`;
  const headers = { "Content-Type": "application/json", Cookie: getAuthCookie("operationsOperator") };
  const list = await fetch(url, { headers });
  if (!list.ok) throw new Error(`Cannot load booths for ${type} (${list.status})`);
  const booth = (await list.json()).find((row) => row.booth_num === boothNum);
  if (!booth?.occupied_by || (expectedTeam != null && booth.occupied_by !== expectedTeam)) return;
  const { occupied_by, entered_at } = booth;
  return fetch(`${url}/${boothNum}/exit`, {
    method: "POST",
    headers,
    body: JSON.stringify({ occupied_by, entered_at }),
  });
}
