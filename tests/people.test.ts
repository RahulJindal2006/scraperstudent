import { beforeEach, expect, test } from "vitest";
import { getDb, type Db } from "@/lib/db";
import { applyRevealed, getPerson, setPersonEmail, upsertPersonFromHit } from "@/lib/people";
import { freshWorld } from "./helpers";

let db: Db;
let userId: string;
const acme = { name: "Acme", domain: "acme.com" };

beforeEach(async () => {
  userId = (await freshWorld({ h1b: false })).id;
  db = await getDb();
});

test("the same person from two sources becomes one record, before any credit is spent revealing them", async () => {
  // Hunter lists her with a full name and an address; Apollo lists her with a hidden surname.
  const fromHunter = await upsertPersonFromHit(db, userId, "hunter", { firstName: "Jane", lastName: "Huffman", title: "Campus Recruiter", email: "jane.huffman@acme.com" }, acme);
  const fromApollo = await upsertPersonFromHit(db, userId, "apollo", { providerPersonId: "p1", firstName: "Jane", lastNameObfuscated: "Hu***n", title: "Campus Recruiter" }, acme);
  expect(fromApollo.id).toBe(fromHunter.id);
  expect(fromApollo).toMatchObject({ full_name: "Jane Huffman", last_obf: null, provider_ids: { apollo: "p1" }, sources: ["hunter", "apollo"] });
  // And the other way round: the hidden-surname record gains the full name.
  const obf = await upsertPersonFromHit(db, userId, "apollo", { providerPersonId: "p2", firstName: "Omar", lastNameObfuscated: "Ha***d" }, acme);
  const full = await upsertPersonFromHit(db, userId, "hunter", { firstName: "Omar", lastName: "Haddad", linkedinUrl: "linkedin.com/in/Omar-Haddad/" }, acme);
  expect(full.id).toBe(obf.id);
  expect(full).toMatchObject({ full_name: "Omar Haddad", last_name: "Haddad", last_obf: null, name_key: "omar haddad", linkedin_key: "in/omar-haddad", provider_ids: { apollo: "p2" } });
  expect((await db.query("select count(*)::int as n from people where user_id = $1", [userId])).rows[0].n).toBe(2);
});

test("two people one source lists separately are never folded together, however alike they look", async () => {
  const a = await upsertPersonFromHit(db, userId, "apollo", { providerPersonId: "w1", firstName: "Wei", lastNameObfuscated: "Zh***g" }, acme);
  const b = await upsertPersonFromHit(db, userId, "apollo", { providerPersonId: "w2", firstName: "Wei", lastNameObfuscated: "Zh***g" }, acme);
  expect(b.id).not.toBe(a.id);
  // Revealing one of them ("Wei Zhang") must not swallow the other ("Wei Zheng"?).
  const revealed = await applyRevealed(db, userId, a, "apollo", { firstName: "Wei", lastName: "Zhang", linkedinUrl: "https://www.linkedin.com/in/wei-zhang-1" });
  expect(revealed).toMatchObject({ id: a.id, full_name: "Wei Zhang", last_obf: null });
  expect(await getPerson(db, b.id)).toMatchObject({ last_name: null, last_obf: "Zh***g", provider_ids: { apollo: "w2" } });
  // The same person seen again later by the same source is recognised by its id.
  const again = await upsertPersonFromHit(db, userId, "apollo", { providerPersonId: "w1", firstName: "Wei", lastNameObfuscated: "Zh***g", title: "University Recruiter" }, acme);
  expect(again).toMatchObject({ id: a.id, full_name: "Wei Zhang", title: "University Recruiter" });
});

test("a reveal that shows two records are one person merges them and keeps the paid-for address", async () => {
  const known = await upsertPersonFromHit(db, userId, "pdl", { firstName: "Sofia", lastName: "Marchetti", linkedinUrl: "https://www.linkedin.com/in/sofia-marchetti" }, { name: "Acme", domain: "acme.io" });
  await setPersonEmail(db, known.id, { email: "sofia@acme.io", source: "pdl", providerStatus: null, inferred: false });
  // Same person at a different domain record, surname hidden by the source.
  const hidden = await upsertPersonFromHit(db, userId, "apollo", { providerPersonId: "s9", firstName: "Sofia", lastNameObfuscated: "Ma***i" }, acme);
  expect(hidden.id).not.toBe(known.id);
  const merged = await applyRevealed(db, userId, hidden, "apollo", { firstName: "Sofia", lastName: "Marchetti", linkedinUrl: "http://www.linkedin.com/in/Sofia-Marchetti/" });
  expect(merged).toMatchObject({ id: hidden.id, email: "sofia@acme.io", email_source: "pdl", provider_ids: { apollo: "s9" } });
  expect(await getPerson(db, known.id)).toBeNull();
  expect(merged.sources.sort()).toEqual(["apollo", "pdl"]);
});

test("names are stored tidily and personal data stays per user", async () => {
  const p = await upsertPersonFromHit(db, userId, "pdl", { fullName: "mary anne o'neil", title: "campus recruiter", country: "usa", linkedinUrl: "javascript:alert(1)" }, acme);
  expect(p).toMatchObject({ first_name: "Mary", last_name: "Anne O'Neil", name_key: "mary oneil", country: "United States", linkedin_url: null });
  const rows = (await db.query("select count(*)::int as n from people where user_id <> $1", [userId])).rows[0].n;
  expect(rows).toBe(0);
});
