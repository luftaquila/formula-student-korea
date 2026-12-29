import { assertSQLiteIntegrity } from "./sqlite-validation.mjs";
import { DEVICE_SCOPES, PERMISSION_KEYS } from "../../shared/common/access-control.js";

const column = (name, type, notnull = 0, pk = 0, defaultValue = null) =>
  Object.freeze({ name, type, notnull, pk, defaultValue });

const LOG_COLUMNS = Object.freeze([
  column("id", "INTEGER", 0, 1),
  column("timestamp", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
  column("level", "TEXT", 1, 0, "'info'"),
  column("action", "TEXT", 1),
  column("actor_email", "TEXT"),
  column("actor_name", "TEXT"),
  column("actor_role", "TEXT"),
  column("target", "TEXT"),
  column("detail", "TEXT"),
  column("ip", "TEXT"),
  column("module", "TEXT"),
]);

const MIGRATION_COLUMNS = Object.freeze([
  column("name", "TEXT", 0, 1),
  column("applied_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
]);

const LOG_INDEXES = Object.freeze([
  ["idx_logs_timestamp", "logs", 0, ["timestamp"]],
  ["idx_logs_action", "logs", 0, ["action"]],
  ["idx_logs_module_timestamp", "logs", 0, ["module", "timestamp"]],
  ["idx_logs_module_id", "logs", 0, ["module", "id"]],
]);

const LOG_TRIGGER = Object.freeze({
  name: "trg_logs_retention",
  table: "logs",
  fragments: [
    "afterinsertonlogs", "deletefromlogs", "moduleisnew.module",
    "orderbyiddesc", "limit-1offset",
  ],
});

const fk = (table, from, to, onDelete) =>
  Object.freeze({ table, from, to, onDelete, onUpdate: "NO ACTION" });

export const SUPPORT_DATABASE_CONTRACTS = Object.freeze({
  auth: Object.freeze({
    tables: Object.freeze({
      users: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("email", "TEXT", 1),
        column("name", "TEXT"),
        column("role", "TEXT", 1),
        column("memo", "TEXT", 0, 0, "''"),
        column("realname", "TEXT", 0, 0, "''"),
        column("phone", "TEXT", 0, 0, "''"),
        column("created_at", "TEXT"),
        column("active", "INTEGER", 0, 0, "1"),
        column("affiliation", "TEXT", 0, 0, "''"),
        column("access_revision", "INTEGER", 1, 0, "0"),
      ]),
      settings: Object.freeze([
        column("key", "TEXT", 0, 1),
        column("value", "TEXT", 1),
      ]),
      applications: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("email", "TEXT", 1),
        column("name", "TEXT"),
        column("realname", "TEXT", 1, 0, "''"),
        column("phone", "TEXT", 1, 0, "''"),
        column("affiliation", "TEXT", 1, 0, "''"),
        column("created_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("updated_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
      ]),
      ops_display: Object.freeze([
        column("user_id", "INTEGER", 0, 1),
        column("description", "TEXT", 1, 0, "''"),
        column("sort_order", "INTEGER", 1, 0, "0"),
      ]),
      user_permission: Object.freeze([
        column("user_id", "INTEGER", 1, 1),
        column("permission_key", "TEXT", 1, 2),
      ]),
      kiosk_device: Object.freeze([
        column("id", "TEXT", 0, 1),
        column("name", "TEXT", 1),
        column("scope", "TEXT", 1),
        column("token_hash", "TEXT"),
        column("pairing_code_hash", "TEXT"),
        column("pairing_code_expires_at", "TEXT"),
        column("created_by", "INTEGER"),
        column("created_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("paired_at", "TEXT"),
        column("last_seen_at", "TEXT"),
        column("revoked_at", "TEXT"),
      ]),
      logs: LOG_COLUMNS,
      schema_migrations: MIGRATION_COLUMNS,
    }),
    indexes: Object.freeze([
      ...LOG_INDEXES,
      ["idx_kiosk_device_token_hash", "kiosk_device", 0, ["token_hash"]],
      ["idx_kiosk_device_pairing_code_hash", "kiosk_device", 0, ["pairing_code_hash"]],
    ]),
    uniqueIndexes: Object.freeze([
      ["users", ["email"]],
      ["applications", ["email"]],
      ["user_permission", ["user_id", "permission_key"]],
      ["kiosk_device", ["token_hash"]],
    ]),
    foreignKeys: Object.freeze({
      ops_display: Object.freeze([fk("users", "user_id", "id", "NO ACTION")]),
      user_permission: Object.freeze([fk("users", "user_id", "id", "CASCADE")]),
      kiosk_device: Object.freeze([fk("users", "created_by", "id", "SET NULL")]),
    }),
    tableSqlFragments: Object.freeze({
      users: Object.freeze(["unique", "check(rolein('admin','official','student'))"]),
      applications: Object.freeze(["emailtextuniquenotnull"]),
      kiosk_device: Object.freeze(["check(scopein('kiosk.queue.register','kiosk.registration.register'))"]),
    }),
    triggers: Object.freeze([LOG_TRIGGER]),
  }),

  calendar: Object.freeze({
    tables: Object.freeze({
      events: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("title", "TEXT", 1),
        column("description", "TEXT", 1, 0, "''"),
        column("location", "TEXT", 1, 0, "''"),
        column("start", "TEXT", 1),
        column("end", "TEXT", 1),
        column("all_day", "INTEGER", 1, 0, "0"),
        column("role", "TEXT", 1, 0, "'official'"),
      ]),
      logs: LOG_COLUMNS,
      schema_migrations: MIGRATION_COLUMNS,
    }),
    indexes: Object.freeze([
      ...LOG_INDEXES,
      ["idx_events_role_start", "events", 0, ["role", "start"]],
      ["idx_events_all_day_end_start", "events", 0, ["all_day", "end", "start"]],
    ]),
    uniqueIndexes: Object.freeze([]),
    foreignKeys: Object.freeze({}),
    tableSqlFragments: Object.freeze({}),
    triggers: Object.freeze([LOG_TRIGGER]),
  }),

  course: Object.freeze({
    tables: Object.freeze({
      course: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("name", "TEXT", 1),
        column("created_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("updated_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("reverse", "INTEGER", 1, 0, "0"),
        column("start_cone_id", "INTEGER"),
      ]),
      course_publication: Object.freeze([
        column("course_id", "INTEGER", 0, 1),
        column("published_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
      ]),
      cone: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("course_id", "INTEGER", 1),
        column("lat", "REAL", 1),
        column("lng", "REAL", 1),
        column("alt", "REAL"),
        column("side", "TEXT", 1),
        column("created_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("updated_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
      ]),
      memo: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("course_id", "INTEGER", 1),
        column("lat", "REAL", 1),
        column("lng", "REAL", 1),
        column("width", "REAL", 1),
        column("height", "REAL", 1),
        column("rotation", "REAL", 1, 0, "0"),
        column("content", "TEXT", 1, 0, "''"),
        column("created_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("updated_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
      ]),
      course_snapshot: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("course_id", "INTEGER", 1),
        column("taken_at", "INTEGER", 1),
        column("actor", "TEXT"),
        column("reason", "TEXT"),
        column("cones_json", "TEXT", 1),
      ]),
      mission: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("course_id", "INTEGER"),
        column("started_at", "INTEGER", 1),
        column("ended_at", "INTEGER"),
        column("status", "TEXT", 1, 0, "'running'"),
        column("waypoints_json", "TEXT", 1),
        column("current_waypoint_idx", "INTEGER", 1, 0, "0"),
        column("spray_results_json", "TEXT", 1, 0, "'{}'"),
        column("updated_at", "INTEGER"),
        column("actor", "TEXT"),
        column("created_at", "INTEGER"),
        column("activated_at", "INTEGER"),
        column("preset_id", "INTEGER"),
        column("lifecycle_state", "TEXT"),
        column("hold_reason", "TEXT"),
        column("finish_behavior", "TEXT", 1, 0, "'stop'"),
        column("plan_hash", "TEXT"),
        column("start_lat", "REAL"),
        column("start_lng", "REAL"),
        column("start_alt", "REAL"),
        column("last_rover_boot_id", "TEXT"),
        column("active_command_id", "TEXT"),
        column("active_hold_id", "TEXT"),
        column("empty_plan_mode", "TEXT"),
        column("protocol_version", "INTEGER", 1, 0, "1"),
      ]),
      rover_boot_session: Object.freeze([
        column("boot_id", "TEXT", 0, 1),
        column("generation", "INTEGER", 1),
        column("first_seen_at", "INTEGER", 1),
        column("last_seen_at", "INTEGER", 1),
        column("last_report_seq", "INTEGER", 1, 0, "-1"),
      ]),
      mission_route_preset: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("course_id", "INTEGER", 1),
        column("name", "TEXT", 1),
        column("finish_behavior", "TEXT", 1, 0, "'stop'"),
        column("created_at", "INTEGER", 1),
        column("updated_at", "INTEGER", 1),
        column("actor", "TEXT"),
      ]),
      mission_route_preset_item: Object.freeze([
        column("id", "TEXT", 0, 1),
        column("preset_id", "INTEGER", 1),
        column("position", "INTEGER", 1),
        column("cone_id", "INTEGER"),
        column("cone_id_snapshot", "INTEGER", 1),
        column("lat_snapshot", "REAL", 1),
        column("lng_snapshot", "REAL", 1),
        column("alt_snapshot", "REAL"),
        column("side_snapshot", "TEXT"),
      ]),
      mission_waypoint: Object.freeze([
        column("id", "TEXT", 0, 1),
        column("mission_id", "INTEGER", 1),
        column("position", "INTEGER"),
        column("cone_id", "INTEGER"),
        column("cone_id_snapshot", "INTEGER"),
        column("lat", "REAL", 1),
        column("lng", "REAL", 1),
        column("alt", "REAL"),
        column("side", "TEXT"),
        column("state", "TEXT", 1, 0, "'pending'"),
        column("outcome", "TEXT"),
        column("attempt_count", "INTEGER", 1, 0, "0"),
        column("completed_at", "INTEGER"),
        column("skipped_at", "INTEGER"),
        column("skip_reason", "TEXT"),
        column("created_at", "INTEGER", 1),
        column("updated_at", "INTEGER", 1),
      ]),
      mission_command: Object.freeze([
        column("id", "TEXT", 0, 1),
        column("mission_id", "INTEGER", 1),
        column("command_seq", "INTEGER", 1),
        column("action", "TEXT", 1),
        column("plan_hash", "TEXT"),
        column("state", "TEXT", 1, 0, "'pending'"),
        column("requested_at", "INTEGER", 1),
        column("acknowledged_at", "INTEGER"),
        column("actor", "TEXT"),
        column("rover_boot_id", "TEXT"),
        column("reject_reason", "TEXT"),
        column("payload_json", "TEXT", 1),
      ]),
      mission_event: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("mission_id", "INTEGER", 1),
        column("event_type", "TEXT", 1),
        column("t", "INTEGER", 1),
        column("waypoint_id", "TEXT"),
        column("command_id", "TEXT"),
        column("rover_boot_id", "TEXT"),
        column("actor", "TEXT"),
        column("before_json", "TEXT"),
        column("after_json", "TEXT"),
        column("detail_json", "TEXT"),
      ]),
      mission_telemetry: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("mission_id", "INTEGER", 1),
        column("t", "INTEGER", 1),
        column("lat", "REAL"),
        column("lng", "REAL"),
        column("fix_status", "TEXT"),
        column("nav_state", "TEXT"),
        column("ntrip_connected", "INTEGER"),
        column("corr_age_ms", "INTEGER"),
        column("ntrip_fail_count", "INTEGER"),
        column("h_acc_m", "REAL"),
        column("altitude_m", "REAL"),
        column("v_acc_m", "REAL"),
      ]),
      gps_config: Object.freeze([
        column("key", "TEXT", 0, 1),
        column("value", "TEXT"),
      ]),
      survey_point: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("name", "TEXT", 1),
        column("lat", "REAL"),
        column("lng", "REAL"),
        column("alt", "REAL"),
        column("h_acc_m", "REAL"),
        column("samples", "INTEGER"),
        column("surveyed_at", "TEXT"),
        column("created_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("updated_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
      ]),
      logs: LOG_COLUMNS,
      schema_migrations: MIGRATION_COLUMNS,
    }),
    indexes: Object.freeze([
      ...LOG_INDEXES,
      ["idx_cone_course", "cone", 0, ["course_id"]],
      ["idx_memo_course", "memo", 0, ["course_id"]],
      ["idx_course_snapshot", "course_snapshot", 0, ["course_id", "taken_at"]],
      ["idx_mission_started", "mission", 0, ["started_at"]],
      ["idx_mission_telemetry", "mission_telemetry", 0, ["mission_id", "t"]],
      [
        "idx_mission_one_active", "mission", 1, [null],
        `CREATE UNIQUE INDEX idx_mission_one_active
          ON mission((1)) WHERE lifecycle_state IN
          ('ready','starting','running','pausing','paused','interrupted','resuming')`,
      ],
      ["idx_mission_preset_course", "mission_route_preset", 0, ["course_id", "updated_at"]],
      ["idx_mission_waypoint_state", "mission_waypoint", 0, ["mission_id", "state", "position"]],
      ["idx_mission_command_pending", "mission_command", 0, ["state", "requested_at"]],
      ["idx_mission_event_mission", "mission_event", 0, ["mission_id", "t", "id"]],
      ["idx_rover_boot_session_generation", "rover_boot_session", 0, ["generation"]],
    ]),
    uniqueIndexes: Object.freeze([
      ["course", ["name"]],
      ["survey_point", ["name"]],
      ["mission_route_preset", ["course_id", "name"]],
      ["mission_route_preset_item", ["preset_id", "position"]],
      ["mission_waypoint", ["mission_id", "position"]],
      ["mission_command", ["mission_id", "command_seq"]],
      ["rover_boot_session", ["generation"]],
    ]),
    foreignKeys: Object.freeze({
      course_publication: Object.freeze([fk("course", "course_id", "id", "CASCADE")]),
      cone: Object.freeze([fk("course", "course_id", "id", "CASCADE")]),
      memo: Object.freeze([fk("course", "course_id", "id", "CASCADE")]),
      course_snapshot: Object.freeze([fk("course", "course_id", "id", "CASCADE")]),
      mission: Object.freeze([fk("course", "course_id", "id", "SET NULL")]),
      mission_telemetry: Object.freeze([fk("mission", "mission_id", "id", "CASCADE")]),
      mission_route_preset: Object.freeze([fk("course", "course_id", "id", "CASCADE")]),
      mission_route_preset_item: Object.freeze([
        fk("cone", "cone_id", "id", "SET NULL"),
        fk("mission_route_preset", "preset_id", "id", "CASCADE"),
      ]),
      mission_waypoint: Object.freeze([
        fk("cone", "cone_id", "id", "SET NULL"),
        fk("mission", "mission_id", "id", "CASCADE"),
      ]),
      mission_command: Object.freeze([fk("mission", "mission_id", "id", "CASCADE")]),
      mission_event: Object.freeze([fk("mission", "mission_id", "id", "CASCADE")]),
    }),
    tableSqlFragments: Object.freeze({
      course: Object.freeze(["nametextnotnullunique"]),
      cone: Object.freeze(["check(sidein('left','right','center'))"]),
      mission: Object.freeze([
        "check(statusin('running','paused','interrupted','completed','stopped','error'))",
      ]),
      rover_boot_session: Object.freeze([
        "generationintegernotnullunique",
        "check(last_report_seqbetween-1and9007199254740991)",
      ]),
      mission_route_preset: Object.freeze([
        "check(finish_behaviorin('stop','return_to_start'))",
      ]),
      mission_waypoint: Object.freeze([
        "check(statein('pending','active','completed','skipped'))",
      ]),
      mission_command: Object.freeze([
        "check(actionin('start','pause','resume','end'))",
        "check(statein('pending','accepted','rejected','superseded'))",
      ]),
      survey_point: Object.freeze(["nametextnotnullunique"]),
    }),
    triggers: Object.freeze([
      LOG_TRIGGER,
      Object.freeze({
        name: "trg_mission_telemetry_retention",
        table: "mission_telemetry",
        fragments: Object.freeze([
          "afterinsertonmission_telemetry", "deletefrommission_telemetry",
          "selectmax(id)frommission_telemetry", "-",
        ]),
      }),
    ]),
  }),

  email: Object.freeze({
    tables: Object.freeze({
      config: Object.freeze([
        column("key", "TEXT", 0, 1),
        column("value", "TEXT", 1, 0, "''"),
      ]),
      email_delivery: Object.freeze([
        column("delivery_key", "TEXT", 1, 1),
        column("message_id", "TEXT"),
      ]),
      email_log: Object.freeze([
        column("id", "INTEGER", 0, 1),
        column("subject", "TEXT", 1),
        column("recipient", "TEXT", 1, 0, "''"),
        column("status", "TEXT", 1, 0, "'sent'"),
        column("error", "TEXT"),
        column("message_id", "TEXT"),
        column("html_content", "TEXT"),
        column("source", "TEXT", 1, 0, "'manual'"),
        column("sent_at", "TEXT", 1, 0, "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
        column("sent_by", "TEXT"),
      ]),
      logs: LOG_COLUMNS,
      schema_migrations: MIGRATION_COLUMNS,
    }),
    indexes: Object.freeze([
      ...LOG_INDEXES,
      ["idx_el_sent_at", "email_log", 0, ["sent_at"]],
      ["idx_el_status_sent_at", "email_log", 0, ["status", "sent_at"]],
    ]),
    uniqueIndexes: Object.freeze([]),
    foreignKeys: Object.freeze({}),
    tableSqlFragments: Object.freeze({}),
    triggers: Object.freeze([
      LOG_TRIGGER,
      Object.freeze({
        name: "trg_email_log_retention",
        table: "email_log",
        fragments: Object.freeze([
          "afterinsertonemail_log", "deletefromemail_log",
          "selectmax(id)fromemail_log", "-",
        ]),
      }),
    ]),
  }),
});

function normalizeDefault(value) {
  if (value == null) return null;
  let normalized = String(value).toLowerCase().replace(/\s+/g, "");
  while (normalized.startsWith("(") && normalized.endsWith(")")) {
    normalized = normalized.slice(1, -1);
  }
  return normalized;
}

function normalizeSql(value) {
  return String(value || "").toLowerCase().replace(/[\s"`\[\]]+/g, "");
}

function actualColumns(db, table) {
  return db.pragma(`table_info(${JSON.stringify(table)})`).map((entry) => ({
    name: entry.name,
    type: String(entry.type || "").toUpperCase(),
    notnull: Number(entry.notnull),
    pk: Number(entry.pk),
    defaultValue: normalizeDefault(entry.dflt_value),
  }));
}

function expectedColumns(columns) {
  return columns.map((entry) => ({
    ...entry,
    defaultValue: normalizeDefault(entry.defaultValue),
  }));
}

function indexColumns(db, index) {
  return db.pragma(`index_info(${JSON.stringify(index)})`).map(({ name }) => name);
}

function hasUniqueIndex(db, table, expected) {
  return db.pragma(`index_list(${JSON.stringify(table)})`).some((index) =>
    Number(index.unique) === 1
      && JSON.stringify(indexColumns(db, index.name)) === JSON.stringify(expected));
}

function actualForeignKeys(db, table) {
  return db.pragma(`foreign_key_list(${JSON.stringify(table)})`).map((entry) => ({
    table: entry.table,
    from: entry.from,
    to: entry.to,
    onDelete: entry.on_delete,
    onUpdate: entry.on_update,
  })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function coursePublicationForm(db) {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'course_publication'").get();
  if (hasTable) return "table";
  return actualColumns(db, "course").some((entry) => entry.name === "is_public") ? "column" : "none";
}

function fail(service, incompatible) {
  throw new Error(`missing or incompatible ${service} runtime schema: ${incompatible.join(", ")}`);
}

export function assertSupportDatabaseSchema(db, service) {
  const contract = SUPPORT_DATABASE_CONTRACTS[service];
  if (!contract) throw new Error(`unknown support database service: ${service}`);
  const incompatible = [];

  // Course publication has three restorable forms; validation never upgrades
  // the source artifact, and the runtime migrates the older two after restore:
  // "table" (current course_publication), "column" (the course.is_public flag
  // it replaced), and "none" (the exact predecessor without publication).
  const publicationForm = service === "course" ? coursePublicationForm(db) : null;
  for (const [table, columns] of Object.entries(contract.tables)) {
    if (table === "course_publication" && publicationForm !== "table") continue;
    const object = db.prepare("SELECT type, sql FROM sqlite_master WHERE name = ?").get(table);
    if (table === "email_delivery") {
      // The immediately preceding Email schema has neither marker nor receipts.
      const migrated = db.prepare("SELECT 1 FROM schema_migrations WHERE name = 'email.delivery_receipts.v1'").get();
      if (!migrated && !object) continue;
      if (!migrated) incompatible.push("email_delivery<migration:missing>");
    }
    if (object?.type !== "table") {
      incompatible.push(`${table}<table:missing>`);
      continue;
    }
    const legacyFlag = service === "course" && table === "course" && publicationForm === "column";
    const expected = legacyFlag ? [...columns, column("is_public", "INTEGER", 1, 0, "0")] : columns;
    if (JSON.stringify(actualColumns(db, table)) !== JSON.stringify(expectedColumns(expected))) {
      incompatible.push(`${table}<table:columns>`);
    }
    const expectedFks = [...(contract.foreignKeys[table] || [])]
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    if (JSON.stringify(actualForeignKeys(db, table)) !== JSON.stringify(expectedFks)) {
      incompatible.push(`${table}<table:foreign-keys>`);
    }
    const normalizedSql = normalizeSql(object.sql);
    const fragments = [
      ...(contract.tableSqlFragments[table] || []),
      ...(legacyFlag ? ["check(is_publicin(0,1))"] : []),
    ];
    for (const fragment of fragments) {
      if (!normalizedSql.includes(fragment)) incompatible.push(`${table}<table:constraint>`);
    }
  }

  for (const [name, table, unique, columns, expectedSql = null] of contract.indexes) {
    const index = db.prepare("SELECT type, tbl_name, sql FROM sqlite_master WHERE name = ?").get(name);
    const indexList = index?.type === "index"
      ? db.pragma(`index_list(${JSON.stringify(table)})`).find((entry) => entry.name === name)
      : null;
    if (index?.tbl_name !== table || Number(indexList?.unique) !== unique
      || JSON.stringify(indexColumns(db, name)) !== JSON.stringify(columns)
      || (expectedSql != null && normalizeSql(index?.sql) !== normalizeSql(expectedSql))) {
      incompatible.push(`${name}<index:definition>`);
    }
  }
  for (const [table, columns] of contract.uniqueIndexes) {
    if (!hasUniqueIndex(db, table, columns)) incompatible.push(`${table}<unique:${columns.join("+")}>`);
  }

  const allowedTriggers = new Set(contract.triggers.map(({ name }) => name));
  for (const trigger of contract.triggers) {
    const object = db.prepare(
      "SELECT type, tbl_name, sql FROM sqlite_master WHERE name = ?",
    ).get(trigger.name);
    const normalizedSql = normalizeSql(object?.sql);
    if (object?.type !== "trigger" || object.tbl_name !== trigger.table
      || trigger.fragments.some((fragment) => !normalizedSql.includes(fragment))) {
      incompatible.push(`${trigger.name}<trigger:definition>`);
    }
  }
  for (const { name } of db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name NOT LIKE 'sqlite_%'",
  ).all()) {
    if (!allowedTriggers.has(name)) incompatible.push(`${name}<trigger:unexpected>`);
  }

  if (incompatible.length) fail(service, incompatible);
  return true;
}

export function validateSupportDatabase(db, service) {
  db.pragma("query_only = ON");
  assertSupportDatabaseSchema(db, service);
  assertSQLiteIntegrity(db);
  if (service === "auth") {
    const invalidRoles = db.prepare(`SELECT DISTINCT role FROM users
      WHERE role NOT IN ('student','official','admin') ORDER BY role`).all();
    const invalidPermissions = db.prepare(`SELECT DISTINCT permission_key FROM user_permission
      WHERE permission_key NOT IN (${PERMISSION_KEYS.map(() => "?").join(",")}) ORDER BY permission_key`).all(...PERMISSION_KEYS);
    const invalidScopes = db.prepare(`SELECT DISTINCT scope FROM kiosk_device
      WHERE scope NOT IN (${DEVICE_SCOPES.map(() => "?").join(",")}) ORDER BY scope`).all(...DEVICE_SCOPES);
    if (invalidRoles.length || invalidPermissions.length || invalidScopes.length) {
      throw new Error(`invalid auth access-control values: ${JSON.stringify({
        roles: invalidRoles.map(({ role }) => role),
        permissions: invalidPermissions.map(({ permission_key: key }) => key),
        deviceScopes: invalidScopes.map(({ scope }) => scope),
      })}`);
    }
  }
  if (service === "course") {
    const hasPublication = actualColumns(db, "course").some((column) => column.name === "is_public");
    const invalidPublication = hasPublication ? db.prepare(`SELECT id FROM course
      WHERE typeof(is_public) != 'integer' OR is_public NOT IN (0, 1)`).all() : [];
    if (invalidPublication.length) {
      throw new Error(`invalid course publication state: ${invalidPublication.map(({ id }) => id).slice(0, 20).join(", ")}`);
    }
  }
  return true;
}
