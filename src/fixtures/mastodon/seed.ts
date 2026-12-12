/**
 * A small, deterministic Mastodon instance built through the ported services (services.ts), so every
 * engine holds the same snowflake ids, counters and notifications.
 *
 *   alice  local, "Alice ✨", profile fields, a long note
 *   bob    local, locked (posts default to private)
 *   carol  remote (remote.example)
 *   dave   remote (other.example), suspended
 *   eve    local, silenced
 *   zoe    remote (social.example), "Zoë 🌸 ゾエ"
 *   frank  local, never posted (dormant)
 *
 * Threads: s1 (alice) ← s3 (carol, mentions alice) ← s4 (alice) ← s5 (alice, self-reply); s6 alice
 * unlisted with two media; s7 zoe in Japanese with #日本語 #Café; s8 eve; s9 dave; s10 alice → bob
 * direct; s11 bob reblogs s1; s12 carol reblogs s7; s2 bob private; s0 alice, 200 days old.
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import {
  newWorld,
  createAccount,
  postStatus,
  reblog,
  favourite,
  follow,
  requestFollow,
  nextSnowflake,
  T0,
  MIN,
  DAY,
  type World
} from "./services.ts";
import { MEDIA_TYPE, type AccountRow, type StatusRow } from "./models.ts";
import { and, eq } from "../../expressions/builders.ts";

export interface Seed {
  world: World;
  a: Record<"alice" | "bob" | "carol" | "dave" | "eve" | "zoe" | "frank", AccountRow>;
  s: Record<string, StatusRow>;
  media: string[];
}

export const LONG_NOTE = `Bonjour! Ich bin Alice. 🐘 ${"Federated timelines, ".repeat(40)}— fin.`;

export async function seedMastodon(orm: RepositoryManager): Promise<Seed> {
  const world = newWorld(orm);
  await orm.ready();
  const alice = await createAccount(world, {
    username: "alice",
    at: T0 - 300 * DAY,
    display_name: "Alice ✨",
    note: LONG_NOTE,
    discoverable: true,
    fields: [
      { name: "Website", value: "https://alice.example", verified_at: "2026-01-01T00:00:00.000Z" },
      { name: "Pronouns", value: "she/her", verified_at: null }
    ]
  });
  const bob = await createAccount(world, { username: "bob", at: T0 - 200 * DAY, display_name: "Bob", locked: true });
  const carol = await createAccount(world, { username: "carol", domain: "remote.example", at: T0 - 100 * DAY, display_name: "Carol" });
  const dave = await createAccount(world, { username: "dave", domain: "other.example", at: T0 - 90 * DAY, suspended_at: new Date(T0 - 10 * DAY) });
  const eve = await createAccount(world, { username: "eve", at: T0 - 80 * DAY, silenced_at: new Date(T0 - 5 * DAY) });
  const zoe = await createAccount(world, { username: "zoe", domain: "social.example", at: T0 - 70 * DAY, display_name: "Zoë 🌸 ゾエ" });
  const frank = await createAccount(world, { username: "frank", at: T0 - 60 * DAY, display_name: "Frank" });

  // Two unattached media of alice's (MediaAttachment rows exist before the status, as in the upload API).
  const media: string[] = [];
  for (const [i, type] of [MEDIA_TYPE.image, MEDIA_TYPE.video].entries()) {
    const id = nextSnowflake(world, T0 + 5 * MIN + i);
    world.m.mediaAttachments.save(
      world.m.mediaAttachments.createInstance({
        uuid: id,
        id,
        account_id: alice.id,
        status_id: null,
        type,
        description: i === 0 ? "A mastodon 🦣" : null,
        shortcode: null,
        file_meta: { original: { width: 640 + i, height: 480 } },
        created_at: new Date(T0 + 5 * MIN + i)
      })
    );
    media.push(id);
  }
  await world.m.mediaAttachments.persist();

  const s0 = await postStatus(world, alice, { text: "An old post", at: T0 - 200 * DAY });
  const s1 = await postStatus(world, alice, { text: "Hello #Mastodon", at: T0 + 1 * MIN, tags: ["Mastodon"] });
  const s2 = await postStatus(world, bob, { text: "Followers only", at: T0 + 2 * MIN });
  const s3 = await postStatus(world, carol, {
    text: "@alice welcome!",
    at: T0 + 3 * MIN,
    inReplyTo: s1,
    mentions: [alice],
    language: "de",
    uri: "https://remote.example/users/carol/statuses/3"
  });
  const s4 = await postStatus(world, alice, { text: "@carol thanks", at: T0 + 4 * MIN, inReplyTo: s3, mentions: [carol] });
  const s5 = await postStatus(world, alice, { text: "(and a follow-up)", at: T0 + 5 * MIN, inReplyTo: s4 });
  // ordered_media_attachment_ids: the order the client asked for (video first), not id order.
  const s6 = await postStatus(world, alice, { text: "Pictures #mastodon #ActivityPub", at: T0 + 6 * MIN, visibility: "unlisted", mediaIds: [media[1]!, media[0]!], tags: ["mastodon", "ActivityPub"] });
  const s7 = await postStatus(world, zoe, {
    text: "こんにちは #日本語 #Café",
    at: T0 + 7 * MIN,
    tags: ["日本語", "Café"],
    language: "ja",
    uri: "https://social.example/users/zoe/statuses/7"
  });
  const s8 = await postStatus(world, eve, { text: "Silenced but public", at: T0 + 8 * MIN });
  const s9 = await postStatus(world, dave, { text: "Suspended", at: T0 + 9 * MIN, uri: "https://other.example/users/dave/statuses/9" });
  const s10 = await postStatus(world, alice, { text: "@bob psst", at: T0 + 10 * MIN, visibility: "direct", mentions: [bob] });
  const s11 = await reblog(world, bob, s1, T0 + 11 * MIN);
  const s12 = await reblog(world, carol, s7, T0 + 12 * MIN);

  await follow(world, bob, alice, T0 + 20 * MIN);
  await follow(world, carol, alice, T0 + 21 * MIN, { languages: ["de", "en"] });
  await follow(world, alice, carol, T0 + 22 * MIN, { reblogs: false });
  await follow(world, zoe, alice, T0 + 23 * MIN, { notify: true });
  await requestFollow(world, carol, bob, T0 + 24 * MIN);

  await favourite(world, bob, s1, T0 + 30 * MIN);
  await favourite(world, carol, s1, T0 + 31 * MIN);
  await favourite(world, zoe, s1, T0 + 32 * MIN);
  await favourite(world, alice, s7, T0 + 33 * MIN);
  await favourite(world, bob, s6, T0 + 34 * MIN);

  // NotificationPolicy (filter_new_accounts) filtered zoe's follow notification for alice.
  const [zoeFollow] = await world.m.notifications.all().filter(and(eq("account_id", alice.id), eq("from_account_id", zoe.id), eq("type", "follow"))).list();
  zoeFollow!.filtered = true;
  world.m.notifications.save(zoeFollow!);
  await world.m.notifications.persist();

  return {
    world,
    a: { alice, bob, carol, dave, eve, zoe, frank },
    s: { s0, s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11, s12 },
    media
  };
}
