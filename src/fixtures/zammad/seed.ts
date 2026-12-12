/**
 * A small, deterministic Zammad system: the lookup rows Zammad seeds (db/seeds/*.rb — ticket states and
 * state types, article senders and types, permissions, roles, object/type lookups), plus a handful of
 * users, organizations, a group tree, group access, tickets, articles and tags. Ids are Zammad's own
 * where Zammad seeds them (user 1 is the system user `-`, owner_id 1 means "unassigned").
 */
import type { ZammadModels, Access } from "./models.ts";

/** "Now" for every scenario (2026-12-01 12:00 UTC); times are offsets from it. */
export const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const at = (offsetMs: number): Date => new Date(NOW + offsetMs);

export const OBJECT = { Ticket: 1, TicketArticle: 2, User: 3, OnlineNotificationStandalone: 4, Group: 5 } as const;
export const OBJECT_NAMES: Record<number, string> = {
  1: "Ticket",
  2: "Ticket::Article",
  3: "User",
  4: "OnlineNotificationStandalone",
  5: "Group"
};
export const STATE_TYPE = { new: 1, open: 2, closed: 3, pendingReminder: 4, pendingAction: 5, removed: 6, merged: 7 } as const;
export const STATE = { new: 1, open: 2, pendingReminder: 3, closed: 4, merged: 5, pendingClose: 6 } as const;
export const SENDER = { Agent: 1, Customer: 2, System: 3 } as const;
export const ARTICLE_TYPE = { email: 1, sms: 2, chat: 3, fax: 4, phone: 5, note: 10, web: 11 } as const;
export const USER = { system: 1, admin: 2, agent1: 3, agent2: 4, nicole: 5, juergen: 6, retired: 7 } as const;
export const ROLE = { Admin: 1, Agent: 2, Customer: 3, Legacy: 4 } as const;
export const GROUP = { Users: 1, Sales: 2, SalesEmea: 3, SalesDach: 4, Support: 5, Support2nd: 6, Archive: 7 } as const;

export async function seedZammad(m: ZammadModels): Promise<void> {
  // --- lookups (db/seeds/ticket_state_types.rb, ticket_states.rb, ticket_article_*.rb) -------------
  const stateTypes = Object.entries({ new: 1, open: 2, closed: 3, "pending reminder": 4, "pending action": 5, removed: 6, merged: 7 });
  const stateTypeRows = new Map<number, ReturnType<typeof m.stateTypes.createInstance>>();
  for (const [name, id] of stateTypes) {
    const row = m.stateTypes.createInstance({ uuid: String(id), id, name });
    stateTypeRows.set(id, row);
    m.stateTypes.save(row);
  }
  const states: Array<[number, string, number, Partial<{ next_state_id: number; ignore_escalation: boolean; default_create: boolean; default_follow_up: boolean }>]> = [
    [STATE.new, "new", STATE_TYPE.new, { default_create: true }],
    [STATE.open, "open", STATE_TYPE.open, { default_follow_up: true }],
    [STATE.pendingReminder, "pending reminder", STATE_TYPE.pendingReminder, { ignore_escalation: true }],
    [STATE.closed, "closed", STATE_TYPE.closed, { ignore_escalation: true }],
    [STATE.merged, "merged", STATE_TYPE.merged, { ignore_escalation: true }],
    [STATE.pendingClose, "pending close", STATE_TYPE.pendingAction, { next_state_id: STATE.closed, ignore_escalation: true }]
  ];
  for (const [id, name, typeId, extra] of states) {
    m.states.save(m.states.createInstance({ uuid: String(id), id, name, name_lower: name.toLowerCase(), state_type: stateTypeRows.get(typeId)!, ...extra }));
  }
  for (const [name, id] of Object.entries(SENDER)) m.articleSenders.save(m.articleSenders.createInstance({ uuid: String(id), id, name }));
  for (const [name, id] of Object.entries(ARTICLE_TYPE)) {
    m.articleTypes.save(m.articleTypes.createInstance({ uuid: String(id), id, name, communication: name !== "note" }));
  }
  for (const [id, name] of Object.entries(OBJECT_NAMES)) m.objectLookups.save(m.objectLookups.createInstance({ uuid: id, id: Number(id), name }));
  for (const [id, name] of [[1, "update"], [2, "create"], [3, "escalation"]] as const) {
    m.typeLookups.save(m.typeLookups.createInstance({ uuid: String(id), id, name }));
  }
  m.tagObjects.save(m.tagObjects.createInstance({ uuid: "1", id: 1, name: "Ticket" }));

  // --- permissions and roles (db/seeds/permissions.rb, roles.rb) ------------------------------------
  const permissionNames = ["admin", "admin.group", "ticket", "ticket.agent", "ticket.customer", "user_preferences", "user_preferences.notifications"];
  const permissions = permissionNames.map((name, i) => m.permissions.createInstance({ uuid: String(i + 1), id: i + 1, name, label: name }));
  for (const p of permissions) m.permissions.save(p);
  const perm = (name: string) => permissions.find((p) => p.name === name)!;
  const roles = [
    m.roles.createInstance({ uuid: "1", id: ROLE.Admin, name: "Admin", name_lower: "admin", permissions: [perm("admin"), perm("user_preferences")] }),
    m.roles.createInstance({ uuid: "2", id: ROLE.Agent, name: "Agent", name_lower: "agent", permissions: [perm("ticket.agent"), perm("user_preferences")] }),
    m.roles.createInstance({ uuid: "3", id: ROLE.Customer, name: "Customer", name_lower: "customer", default_at_signup: true, permissions: [perm("ticket.customer"), perm("user_preferences")] }),
    // an inactive role still holding agent rights: Zammad ignores it (roles.active = true in every scope)
    m.roles.createInstance({ uuid: "4", id: ROLE.Legacy, name: "Legacy Agent", name_lower: "legacy agent", active: false, permissions: [perm("ticket.agent")] })
  ];
  for (const r of roles) m.roles.save(r);
  const role = (id: number) => roles.find((r) => r.id === id)!;

  // --- organizations, users -------------------------------------------------------------------------
  m.organizations.save(m.organizations.createInstance({ uuid: "1", id: 1, name: "Zammad Foundation", name_lower: "zammad foundation", created_at: at(-30 * DAY), updated_at: at(-30 * DAY) }));
  m.organizations.save(m.organizations.createInstance({ uuid: "2", id: 2, name: "Ärzte ohne Grenzen", name_lower: "ärzte ohne grenzen", shared: false, created_at: at(-20 * DAY), updated_at: at(-20 * DAY) }));
  const users: Array<[number, string, string, string, number[], Partial<{ organization_id: number; active: boolean }>]> = [
    [USER.system, "-", "", "", [], {}],
    [USER.admin, "admin@example.com", "Ada", "Admin", [ROLE.Admin, ROLE.Agent], {}],
    [USER.agent1, "agent1@example.com", "Agnes", "Agent", [ROLE.Agent], {}],
    [USER.agent2, "agent2@example.com", "Bodo", "Bearbeiter", [ROLE.Agent, ROLE.Legacy], {}],
    [USER.nicole, "nicole.braun@zammad.org", "Nicole", "Braun", [ROLE.Customer], { organization_id: 1 }],
    [USER.juergen, "j.mueller@aerzte.example", "Jürgen", "Müller", [ROLE.Customer], { organization_id: 2 }],
    [USER.retired, "retired@example.com", "Rita", "Rente", [ROLE.Agent], { active: false }]
  ];
  for (const [id, login, firstname, lastname, roleIds, extra] of users) {
    m.users.save(
      m.users.createInstance({
        uuid: String(id),
        id,
        login,
        login_lower: login.toLowerCase(),
        email: login.includes("@") ? login : "",
        firstname,
        lastname,
        roles: roleIds.map(role),
        created_at: at(-10 * DAY + id * MIN),
        updated_at: at(-10 * DAY + id * MIN),
        ...extra
      })
    );
  }

  // --- groups: a tree by parent_id, `name` holds the full path ---------------------------------------
  const groups: Array<[number, string, number | null, Partial<{ assignment_timeout: number; active: boolean }>]> = [
    [GROUP.Users, "Users", null, {}],
    [GROUP.Sales, "Sales", null, {}],
    [GROUP.SalesEmea, "Sales::EMEA", GROUP.Sales, {}],
    [GROUP.SalesDach, "Sales::EMEA::DACH", GROUP.SalesEmea, {}],
    [GROUP.Support, "Support", null, { assignment_timeout: 30 }],
    [GROUP.Support2nd, "Support::2nd Level", GROUP.Support, { assignment_timeout: 0 }],
    [GROUP.Archive, "Archive", null, { active: false, assignment_timeout: 10 }]
  ];
  for (const [id, name, parent, extra] of groups) {
    m.groups.save(
      m.groups.createInstance({
        uuid: String(id),
        id,
        name,
        name_lower: name.toLowerCase(),
        name_last: name.split("::").at(-1)!,
        ...(parent === null ? {} : { parent_id: parent }),
        created_at: at(-30 * DAY),
        ...extra
      })
    );
  }

  // --- group access: groups_users and roles_groups ---------------------------------------------------
  const userAccess: Array<[number, number, Access]> = [
    [USER.admin, GROUP.Users, "full"],
    [USER.agent1, GROUP.Users, "full"],
    [USER.agent1, GROUP.Sales, "read"],
    [USER.agent1, GROUP.Support, "full"],
    [USER.agent1, GROUP.Archive, "full"], // inactive group: never counts
    [USER.agent2, GROUP.Support, "overview"],
    [USER.agent2, GROUP.SalesEmea, "change"],
    [USER.retired, GROUP.Users, "full"] // inactive user: never counts
  ];
  for (const [user_id, group_id, access] of userAccess) {
    m.userGroups.save(m.userGroups.createInstance({ uuid: `${user_id}:${group_id}:${access}`, user_id, group_id, access }));
  }
  const roleAccess: Array<[number, number, Access]> = [
    [ROLE.Agent, GROUP.Support2nd, "read"],
    [ROLE.Legacy, GROUP.Sales, "full"] // inactive role: never counts
  ];
  for (const [role_id, group_id, access] of roleAccess) {
    m.roleGroups.save(m.roleGroups.createInstance({ uuid: `${role_id}:${group_id}:${access}`, role_id, group_id, access }));
  }

  // --- tickets ---------------------------------------------------------------------------------------
  type T = Parameters<typeof m.tickets.createInstance>[0] & { id: number };
  const tickets: T[] = [
    { id: 1, number: "31001", title: "Drucker im 2. OG druckt nicht", group_id: GROUP.Users, state_id: STATE.open, owner_id: USER.agent1, customer_id: USER.nicole, organization_id: 1, created_at: at(-5 * DAY), escalation_at: at(-1 * HOUR), first_response_escalation_at: at(-1 * HOUR) },
    { id: 2, number: "31002", title: "Invoice 2026-11 missing", group_id: GROUP.Sales, state_id: STATE.new, owner_id: USER.system, customer_id: USER.nicole, organization_id: 1, created_at: at(-4 * DAY), escalation_at: at(10 * MIN) },
    { id: 3, number: "31003", title: "MÜLLER: Zugang gesperrt", group_id: GROUP.Support, state_id: STATE.open, owner_id: USER.agent1, customer_id: USER.juergen, organization_id: 2, created_at: at(-4 * DAY), escalation_at: at(2 * HOUR), last_owner_update_at: at(-2 * HOUR) },
    { id: 4, number: "31004", title: "VPN drops every hour", group_id: GROUP.Support, state_id: STATE.pendingReminder, owner_id: USER.agent2, customer_id: USER.nicole, organization_id: 1, created_at: at(-3 * DAY), pending_time: at(-30 * MIN) },
    { id: 5, number: "31005", title: "Angebot für 20 Lizenzen", group_id: GROUP.SalesDach, state_id: STATE.pendingClose, owner_id: USER.agent2, customer_id: USER.juergen, organization_id: 2, created_at: at(-3 * DAY), pending_time: at(-1 * DAY) },
    { id: 6, number: "31006", title: "Old laptop return", group_id: GROUP.Users, state_id: STATE.closed, owner_id: USER.agent1, customer_id: USER.nicole, organization_id: 1, created_at: at(-2 * DAY), close_at: at(-1 * DAY) },
    { id: 7, number: "31007", title: "Passwort zurücksetzen", group_id: GROUP.Support, state_id: STATE.new, owner_id: USER.system, customer_id: USER.juergen, organization_id: 2, created_at: at(-2 * DAY), escalation_at: at(5 * HOUR) },
    { id: 8, number: "31008", title: "Archived request", group_id: GROUP.Archive, state_id: STATE.open, owner_id: USER.agent1, customer_id: USER.nicole, organization_id: 1, created_at: at(-1 * DAY) },
    { id: 9, number: "31009", title: "Second level escalation", group_id: GROUP.Support2nd, state_id: STATE.open, owner_id: USER.agent1, customer_id: USER.nicole, organization_id: 1, created_at: at(-2 * DAY), last_owner_update_at: at(-10 * HOUR) }
  ];
  for (const t of tickets) {
    m.tickets.save(
      m.tickets.createInstance({
        uuid: String(t.id),
        priority_id: 2,
        updated_at: t.created_at,
        created_by_id: USER.admin,
        updated_by_id: USER.admin,
        article_count: 0,
        ...t
      })
    );
  }

  // --- tag items + tags (Tag.tag_add) ----------------------------------------------------------------
  const items = ["printer", "VIP", "billing", "Störung", "vpn"];
  items.forEach((name, i) => m.tagItems.save(m.tagItems.createInstance({ uuid: String(i + 1), id: i + 1, name, name_downcase: name.toLowerCase() })));
  const tagged: Array<[number, number]> = [
    [1, 1], [1, 4], [1, 2], // ticket 1: printer, Störung, VIP (insertion order = tags.id order)
    [2, 3], [2, 2],
    [3, 4], [3, 2],
    [4, 5], [4, 4],
    [7, 4]
  ];
  tagged.forEach(([ticket, item], i) =>
    m.tags.save(m.tags.createInstance({ uuid: String(i + 1), id: i + 1, tag_item_id: item, tag_object_id: 1, o_id: ticket, created_by_id: USER.agent1, created_at: at(-1 * DAY + i * MIN) }))
  );

  await m.tickets.persist();
}
