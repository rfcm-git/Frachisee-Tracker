/* Tests for the Sync from source files rules. Run: npm test (in frontend). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_KEEP, SHEETS, SOURCE_FILES, addressOf, blockedKeys, buildPlan, cleanNum, combineFiles, identifyFile, nameKey, parsePhones,
  personOf, phoneKey, pickStorePhone, readSheet, sameText, splitAddress, splitEmails, zip5,
} from "../src/features/sync/syncRules.js";

const source = (id) => SOURCE_FILES.find((file) => file.id === id);

describe("which file is which", () => {
  it("tells the 3 files apart by name", () => {
    assert.equal(identifyFile("Master_Master_combined (synced).xlsx").id, "master");
    assert.equal(identifyFile("530-543 Master Contact Sheet (synced).xlsx").id, "la");
    assert.equal(identifyFile("540-Houston Master Contact Sheet (synced).xlsx").id, "houston");
    assert.equal(identifyFile("Some other file.xlsx"), null);
  });

  it("reads columns by header name in any order and names the missing ones", () => {
    const grid = [["Store #", "FBC", "Contract #", "Owner Name", "Display Name", "OM Display Name", "OM Email"], [3219, "a@x.com", "530123", "Ann", "Al", "Om", "o@x.com"]];
    const { rows } = readSheet(grid, SHEETS.assignments);
    assert.equal(rows[0].num, "3219");
    assert.equal(rows[0].fbcEmail, "a@x.com");
    assert.deepEqual(readSheet([["Store #", "FBC"]], SHEETS.assignments).missing, ["Contract #", "Owner Name", "Display Name", "OM Email", "OM Display Name"]);
  });

  it("store numbers are text, whatever Excel stored", () => {
    assert.equal(cleanNum(3219), "3219");
    assert.equal(cleanNum("#3219"), "3219");
    assert.equal(cleanNum("3219.0"), "3219");
  });
});

describe("emails", () => {
  it("splits by comma, semicolon, space and new line, lowercase, skips anything that isn't an email", () => {
    assert.deepEqual(splitEmails("Ann@X.com; bob@y.com,\ncarl@z.org not-an-email ann@x.com"), ["ann@x.com", "bob@y.com", "carl@z.org"]);
    assert.deepEqual(splitEmails(""), []);
  });
});

describe("phones", () => {
  it("takes the number labeled Store, otherwise the first one", () => {
    assert.equal(pickStorePhone("(916) 780-8787 (Store) (909) 583-4156 (Shiela Cell)"), "(916) 780-8787");
    assert.equal(pickStorePhone("(909) 583-4156 (Shiela Cell) (916) 780-8787 (Store)"), "(916) 780-8787");
    assert.equal(pickStorePhone("916.780.8787"), "(916) 780-8787");
    assert.equal(pickStorePhone(9167808787), "(916) 780-8787");
    assert.equal(pickStorePhone("none"), "");
  });

  it("an area code in brackets right after a number is a number, not a label", () => {
    const phones = parsePhones("(916) 555-1234 (909) 555-0000");
    assert.deepEqual(phones.map((item) => item.phone), ["(916) 555-1234", "(909) 555-0000"]);
  });

  it("compares by the last 10 digits", () => {
    assert.equal(phoneKey("+1 916-780-8787"), phoneKey("(916) 780-8787"));
  });
});

describe("addresses", () => {
  it("splits a whole address in one cell", () => {
    assert.deepEqual(splitAddress("6023 Florin Rd Suite 500A | Sacramento, CA 95823"), { address: "6023 Florin Rd Suite 500A", city: "Sacramento", state: "CA", zip: "95823" });
    assert.deepEqual(splitAddress("1051 El Camino Real, Redwood City, CA, 94063"), { address: "1051 El Camino Real", city: "Redwood City", state: "CA", zip: "94063" });
    assert.deepEqual(splitAddress("2029 J Street | Sacramento CA"), { address: "2029 J Street", city: "Sacramento", state: "CA", zip: "" });
    assert.deepEqual(splitAddress("UCSF 500 Parnassus Ave. Level 1, San Francisco,Ca 94143"), { address: "UCSF 500 Parnassus Ave. Level 1", city: "San Francisco", state: "CA", zip: "94143" });
  });

  it("gives up (no change) when it can't split safely", () => {
    assert.equal(splitAddress("1205 Plaza Ave Escalon CA 95320"), null);
    assert.equal(splitAddress("Hilltop Plaza | 3800 F. Klose Way | Richmond, CA 94806"), null);
    assert.equal(splitAddress("123 Main St, Springfield, ZZ 12345"), null);
    assert.equal(addressOf({ address: "1205 Plaza Ave Escalon CA 95320", city: "", state: "", zip: "" }), null);
  });

  it("uses City / State / Zip when they are filled", () => {
    assert.deepEqual(addressOf({ address: "10 Oak St | ignored", city: "Fresno", state: "ca", zip: 93701 }), { address: "10 Oak St", city: "Fresno", state: "CA", zip: "93701" });
  });

  it("ignores case, spaces, punctuation and a longer version of the same address", () => {
    assert.ok(sameText("968 Admiral Callaghan Ln", "968 Admiral Callaghan Ln, Vallejo Ca 94510"));
    assert.ok(sameText("123 Main Street, Suite 4", "123 main st ste 4"));
    assert.ok(!sameText("12 Main St", "123 Main St"));
  });

  it("compares zips by the first 5 digits", () => {
    assert.equal(zip5("95841-2603"), zip5("95841"));
  });
});

describe("names and FBC / OM cells", () => {
  it("owner names match in any word order", () => {
    assert.equal(nameKey("Doe, John"), nameKey("john  DOE"));
    assert.equal(nameKey("Rohit & Raghu"), nameKey("Rohit and Raghu"));
  });

  it("None or blank leaves the FBC / OM as is", () => {
    assert.equal(personOf("None", "None"), null);
    assert.equal(personOf("", "Someone"), null);
    assert.deepEqual(personOf("Rajeev@X.com", "Rajeev"), { email: "rajeev@x.com", name: "Rajeev" });
  });
});

/* ---------------------------------------------------------------- combining and planning */

const contact = (num, extra = {}) => ({ num, territory: "530", owner: "Doe, John", email: "john@x.com", address: "1 Main St", city: "Los Angeles", state: "CA",
  zip: "90001", cell: "", other: "", phone: "(213) 555-0001", ...extra });
const assignment = (num, extra = {}) => ({ num, contract: "530001", owner: "John Doe", fbcEmail: "rajeev@x.com", fbcName: "Rajeev", omEmail: "charlena@x.com", omName: "Charlena", ...extra });

describe("file priority", () => {
  it("530-543 and Houston win over Master_Master_combined, with a note when they disagree", () => {
    const combined = combineFiles([
      { source: source("la"), contacts: [contact("100")], assignments: [assignment("100")] },
      { source: source("master"), contacts: [], assignments: [assignment("100", { fbcEmail: "natalie@x.com", fbcName: "Natalie", omEmail: "gabriela@x.com", omName: "Gabriela" })] },
    ]);
    assert.equal(combined.stores.get("100").assignment.fbcEmail, "rajeev@x.com");
    assert.equal(combined.notes.length, 1);
    assert.match(combined.notes[0].text, /disagree.*Natalie vs Rajeev.*Using 530-543/);
  });
});

function tracker() {
  return {
    franchisees: [
      { id: 1, name: "John Doe", territory: "530", contacts: [{ type: "email", value: "john@x.com" }, { type: "cell", value: "(213) 555-9999" }] },
      { id: 2, name: "Ann Lee", territory: "530", contacts: [{ type: "email", value: "ann@x.com" }] },
      { id: 3, name: "Rohit and Raghu", territory: "530", contacts: [] },
      { id: 4, name: "Gone Owner", territory: "530", contacts: [] },
    ],
    stores: [
      { id: 11, num: "100", franchisee_id: 1, territory: "530", address: "1 Main St.", city: "los angeles", state: "CA", zip: "90001-1234", phone: "213-555-0001", fbc_id: 21, om_id: 22 },
      { id: 12, num: "200", franchisee_id: 1, territory: "530", address: "2 Main St", city: "Los Angeles", state: "CA", zip: "90002", phone: "(213) 555-0002", fbc_id: 21, om_id: 22 },
      { id: 13, num: "21151", franchisee_id: 2, territory: "530", address: "", city: "", state: "", zip: "", phone: "", fbc_id: null, om_id: null },
      { id: 14, num: "300", franchisee_id: 4, territory: "530", address: "3 Main St", city: "Los Angeles", state: "CA", zip: "90003", phone: "", fbc_id: 23, om_id: null },
    ],
    staff: [
      { id: 21, name: "Rajeev", role: "FBC", email: "rajeev@x.com", contacts: [] },
      { id: 22, name: "Charlena", role: "OM", email: "charlena@x.com", contacts: [] },
      { id: 23, name: "Old FBC", role: "FBC", email: "old@x.com", contacts: [] },
    ],
    issues: [{ store_num: "300" }], onboarding: [], callLogs: [{ store_num: "300" }, { store_num: "300" }],
  };
}

const planFor = (contacts, assignments, keep = new Set(DEFAULT_KEEP.map((item) => item.key))) =>
  buildPlan(tracker(), combineFiles([{ source: source("la"), contacts, assignments }]), keep);

describe("the plan", () => {
  it("ZIP+4, phone format, address punctuation and case are not changes", () => {
    const plan = planFor([contact("100"), contact("200", { address: "2 Main St", phone: "(213) 555-0002", zip: "90002" })], [assignment("100"), assignment("200")]);
    assert.deepEqual(plan.changes.filter((item) => item.num === "100" || item.num === "200"), []);
  });

  it("empty cells never clear a saved value", () => {
    const plan = planFor([contact("100", { address: "", city: "", state: "", zip: "", phone: "", territory: "" })], [assignment("100", { fbcEmail: "", omEmail: "None" })]);
    assert.deepEqual(plan.changes.filter((item) => item.num === "100"), []);
  });

  it("finds the owner by email first and moves the store to them", () => {
    const plan = planFor([contact("100", { owner: "A. Lee (new spelling)", email: "ann@x.com" })], [assignment("100")]);
    const move = plan.changes.find((item) => item.num === "100" && item.column === "franchisee_id");
    assert.equal(move.value, 2);
    assert.equal(move.after, "Ann Lee");
  });

  it("adds a new owner, and the store move needs it", () => {
    const plan = planFor([contact("100", { owner: "New Person", email: "new@x.com" })], [assignment("100")]);
    const add = plan.adds.find((item) => item.kind === "franchisee");
    assert.equal(add.record.name, "New Person");
    const move = plan.changes.find((item) => item.column === "franchisee_id");
    assert.deepEqual(move.needs, [add.key]);
    const selected = new Set([move.key]);
    assert.ok(blockedKeys(plan, selected).has(move.key), "the move can't be saved without the new owner");
  });

  it("adds new emails and phones to the owner, never the keep-list email", () => {
    const plan = planFor([contact("100", { email: "john@x.com; extra@x.com, vanessa@wolflawfirm.com", cell: "(213) 555-9999 (213) 555-7777" })], [assignment("100")]);
    const added = plan.adds.filter((item) => item.kind === "contact").map((item) => item.after);
    assert.deepEqual(added.sort(), ["(213) 555-7777", "extra@x.com"]);
    assert.ok(plan.kept >= 1);
  });

  it("a new FBC email adds a staff row with the Display Name", () => {
    const plan = planFor([contact("100")], [assignment("100", { fbcEmail: "natalie@x.com", fbcName: "Natalie" })]);
    const add = plan.adds.find((item) => item.kind === "staff");
    assert.deepEqual(add.record, { name: "Natalie", role: "FBC", email: "natalie@x.com", contacts: [{ type: "email", value: "natalie@x.com" }] });
    assert.equal(plan.changes.find((item) => item.column === "fbc_id").after, "Natalie (new)");
  });

  it("offers deletes, holds back the keep list, and shows what a store still has", () => {
    const plan = planFor([contact("100"), contact("200")], [assignment("100"), assignment("200")]);
    assert.deepEqual(plan.deletes.stores.map((item) => item.num), ["300"]);
    assert.equal(plan.deletes.stores[0].issues, 1);
    assert.equal(plan.deletes.stores[0].calls, 2);
    // Ann Lee still owns store 21151 (keep list); Gone Owner only owns store 300, which is itself offered for deletion.
    assert.deepEqual(plan.deletes.franchisees.map((item) => item.title), ["Gone Owner"]);
    assert.match(plan.deletes.franchisees[0].sub, /store 300.*kept unless/);
    assert.deepEqual(plan.deletes.staff.map((item) => item.title), ["Old FBC"]);
    assert.equal(plan.deletes.staff[0].stillOn, 1);
  });

  it("without the keep list, store 21151 and Rohit and Raghu would be offered", () => {
    const plan = planFor([contact("100"), contact("200")], [assignment("100"), assignment("200")], new Set());
    assert.ok(plan.deletes.stores.some((item) => item.num === "21151"));
    assert.ok(plan.deletes.franchisees.some((item) => item.title === "Rohit and Raghu"));
  });

  it("a real change shows old and new", () => {
    const plan = planFor([contact("100", { zip: "90011", phone: "(213) 555-1111 (Store)" })], [assignment("100")]);
    const zip = plan.changes.find((item) => item.column === "zip");
    assert.deepEqual([zip.before, zip.after], ["90001-1234", "90011"]);
    assert.equal(plan.changes.find((item) => item.column === "phone").after, "(213) 555-1111");
  });
});
