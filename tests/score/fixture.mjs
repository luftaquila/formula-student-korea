import {
  startTestApp,
  makeAuthCookie,
  setupTestEnv,
  TRUST_JWT,
} from '../helpers/test-utils.mjs';
import { createScoreApp } from '../../competition/modules/score/index.mjs';

setupTestEnv();

export const adminCookie = makeAuthCookie({ email: 'admin@test.com', name: 'Admin', role: 'admin' });
export const scoreOperatorCookie = makeAuthCookie({
  email: 'score-operator@test.com', name: 'Score Operator', role: 'official', permissions: ['score.operate'],
});
export const scoreManagerCookie = makeAuthCookie({
  email: 'score-manager@test.com', name: 'Score Manager', role: 'official', permissions: ['score.manage'],
});
export const unrelatedOfficialCookie = makeAuthCookie({
  email: 'traffic-manager@test.com', name: 'Traffic Manager', role: 'official', permissions: ['traffic.manage'],
});

export function startScore(competitionQueries = createCompetitionQueries()) {
  return startTestApp(createScoreApp, { validateUser: TRUST_JWT, competitionQueries });
}

const mainRecords = [
  { rowid: 1, time: '2026-01-01T10:00:00', num: 1, univ: '서울대', team: '팀A', type: '가속', result: 50000, status: null, cones: 0, oc: 0, scoreboard: 1 },
  { rowid: 2, time: '2026-01-01T10:05:00', num: 1, univ: '서울대', team: '팀A', type: '가속', result: 48000, status: null, cones: 1, oc: 0, scoreboard: 1 },
  { rowid: 3, time: '2026-01-01T10:10:00', num: 2, univ: '카이스트', team: '팀B', type: '가속', result: 52000, status: null, cones: 0, oc: 1, scoreboard: 1 },
];
export const richTemplate = [{
  id: 100, year: 2026, level: 'category', name: '코너웨이트', sort_order: 0,
  subcategories: [{
    id: 101, year: 2026, level: 'subcategory', name: '측정', sort_order: 0, parent_id: 100,
    groups: [{
      id: 102, year: 2026, level: 'group', name: '값', sort_order: 0, parent_id: 101,
      items: [
        { id: 201, name: '공차중량', answer_type: 'number', year: 2026, level: 'item', sort_order: 0 },
        { id: 202, name: 'FL', answer_type: 'number', year: 2026, level: 'item', sort_order: 1 },
        { id: 203, name: 'FR', answer_type: 'number', year: 2026, level: 'item', sort_order: 2 },
        { id: 204, name: 'RL', answer_type: 'number', year: 2026, level: 'item', sort_order: 3 },
        { id: 205, name: 'RR', answer_type: 'number', year: 2026, level: 'item', sort_order: 4 },
      ],
    }],
  }],
}];

function teamEntries(year, rich = false) {
  const energyIntegration = [2087, 2088].includes(Number(year));
  const entries = {
    1: { id: 1, num: 1, univ: '서울대', team: '팀A', type: energyIntegration ? 'C-Formula' : 'EV', active: true },
    2: { id: 2, num: 2, univ: '카이스트', team: '팀B', type: energyIntegration ? 'E-Formula' : 'EV', active: true },
  };
  if (rich) entries[3] = { id: 3, num: 3, univ: '연세대', team: '팀C', type: 'EV', active: true };
  if (rich) entries[4] = { id: 4, num: 4, univ: '한양대', team: '팀D', type: 'EV', active: true };
  return entries;
}

export function createCompetitionQueries({ rich = false, records = null, modes = null } = {}) {
  return {
    teams: { moduleEntries: (year) => teamEntries(year, rich) },
    inspection: {
      summary: () => ({ categories: [{ id: rich ? 100 : 1, name: '코너웨이트' }], teams: {} }),
      templateTree: () => rich ? richTemplate : [],
      bulkAnswers: () => rich ? { 1: { 201: '250', 202: '63', 203: '62', 204: '64', 205: '61' } } : {},
    },
    traffic: {
      yearRecordGroups: (year) => records ? records(year) : rich ? [
      {
        name: `FSK ${year} 가속 1차`,
        records: [
          { rowid: 1, time: '2026-01-01T10:00:00Z', num: 1, univ: 'A', team: 'A', type: '가속', result: 50000, status: null, cones: 1, oc: 0, scoreboard: 1 },
          { rowid: 2, time: '2026-01-01T10:01:00Z', num: 2, univ: 'B', team: 'B', type: '가속', result: 48000, status: 'DNF', cones: 0, oc: 0, scoreboard: 0 },
          { rowid: 3, time: '2026-01-01T10:02:00Z', num: 3, univ: 'C', team: 'C', type: '가속', result: null, status: 'DNF', cones: 0, oc: 0, scoreboard: 1 },
        ],
      },
      {
        name: `FSK ${year} 가속 2차`,
        records: [
          { rowid: 4, time: '2026-01-01T10:03:00Z', num: 1, univ: 'A', team: 'A', type: '가속', result: 55000, status: null, cones: 0, oc: 0, scoreboard: 1 },
          { rowid: 5, time: '2026-01-01T10:04:00Z', num: 2, univ: 'B', team: 'B', type: '가속', result: 49000, status: 'DSQ', cones: 0, oc: 0, scoreboard: 0 },
          { rowid: 6, time: '2026-01-01T10:05:00Z', num: 3, univ: 'C', team: 'C', type: '가속', result: null, status: 'DNF', cones: 0, oc: 0, scoreboard: 1 },
          { rowid: 8, time: '2026-01-01T10:06:00Z', num: 2, univ: 'B', team: 'B', type: '가속', result: null, status: 'DNS', cones: 0, oc: 0, scoreboard: 1 },
          { rowid: 9, time: '2026-01-01T10:07:00Z', num: 4, univ: 'D', team: 'D', type: '가속', result: null, status: 'DNS', cones: 0, oc: 0, scoreboard: 1 },
        ],
      },
      {
        name: `FSK ${year} 스키드패드`,
        records: [
          { rowid: 7, time: '2026-01-01T10:06:00Z', num: 1, univ: 'A', team: 'A', type: '스키드패드', result: 30000, status: null, cones: 0, oc: 0, scoreboard: 1 },
        ],
      },
    ] : [{ name: `FSK ${year} 가속 1차`, records: mainRecords }],
      eventModes: () => modes ?? (rich ? [
        { event_type: '가속', enabled: 1 },
        { event_type: '스키드패드', enabled: 0 },
        { event_type: '오토크로스', enabled: 1 },
      ] : [
        { event_type: '가속', enabled: 1 },
        { event_type: '스키드패드', enabled: 1 },
      ]),
    },
  };
}
