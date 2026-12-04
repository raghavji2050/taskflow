import { describe, expect, it } from "vitest";
import { extractNewTaskTrigger, findDueDate, istToday, parseTaskDraft } from "@/lib/voice-task-parser";

// Fri 4 Dec 2026, 11:30 AM IST
const NOW = new Date("2026-12-04T06:00:00Z");
// Fri 4 Dec 2026 01:30 AM UTC = 7:00 AM IST... use a late-evening UTC time that is already Sat 5 Dec in IST
const LATE = new Date("2026-12-04T20:00:00Z");

const members = [
  { id: "u-rahul", name: "Rahul Sharma" },
  { id: "u-priya", name: "Priya Mehta" },
  { id: "u-me", name: "Raghav Ji" },
];
const projects = [
  { id: "p-web", name: "Website", workspaceId: "w1" },
  { id: "p-web2", name: "Website Redesign", workspaceId: "w1" },
];
const parse = (text: string, now = NOW, m = members) => {
  const r = parseTaskDraft(text, { now, members: m, projects });
  if ("error" in r) throw new Error(r.error);
  return r;
};

describe("parseTaskDraft (Hinglish + English)", () => {
  it("the headline example", () => {
    const r = parse("Rahul ko kal tak login bug fix karna hai");
    expect(r).toMatchObject({ title: "Login bug fix", assigneeId: "u-rahul", dueDate: "2026-12-05", priority: "MEDIUM" });
  });

  it("uses the IST calendar day, not UTC", () => {
    expect(istToday(LATE).toISOString().slice(0, 10)).toBe("2026-12-05");
    expect(parse("Rahul ko kal tak login bug fix karna hai", LATE).dueDate).toBe("2026-12-06");
    expect(parse("report bhejna hai aaj", LATE).dueDate).toBe("2026-12-05");
  });

  it.each([
    ["aaj", "2026-12-04"],
    ["today", "2026-12-04"],
    ["kal", "2026-12-05"],
    ["tomorrow", "2026-12-05"],
    ["parson", "2026-12-06"],
    ["day after tomorrow", "2026-12-06"],
    ["by friday", "2026-12-11"], // today is Friday: next Friday
    ["monday", "2026-12-07"],
    ["agle somvar", "2026-12-07"],
    ["next week", "2026-12-07"],
    ["shukravar tak", "2026-12-11"],
    ["in 3 days", "2026-12-07"],
    ["2 din mein", "2026-12-06"],
    ["15 dec", "2026-12-15"],
    ["dec 20th", "2026-12-20"],
    ["on 3rd january", "2027-01-03"],
    ["2026-12-31", "2026-12-31"],
    ["12/12", "2026-12-12"],
  ])("due phrase %s", (phrase, expected) => {
    const m = findDueDate(`send invoice ${phrase}`, NOW);
    expect(m && m.date.toISOString().slice(0, 10)).toBe(expected);
  });

  it("rejects impossible dates", () => {
    expect(findDueDate("fix 31 feb", NOW)).toBeNull();
  });

  it("English: ask X to ... by weekday", () => {
    const r = parse("Ask Priya to send the invoice by friday");
    expect(r).toMatchObject({ title: "Send the invoice", assigneeId: "u-priya", dueDate: "2026-12-11" });
  });

  it("English: assign to full name", () => {
    const r = parse("Assign homepage copy to Rahul Sharma on 15 dec");
    expect(r).toMatchObject({ title: "Homepage copy", assigneeId: "u-rahul", dueDate: "2026-12-15" });
  });

  it("only accepts names that are real members", () => {
    const r = parse("Client ko report bhejna hai kal tak");
    expect(r.assigneeId).toBeNull();
    expect(r.ambiguousAssignee).toBeNull();
    expect(r.title).toBe("Client ko report bhejna");
    expect(r.dueDate).toBe("2026-12-05");
  });

  it("refuses to guess between two people with the same first name", () => {
    const r = parse("Rahul ko login fix karna hai", NOW, [...members, { id: "u-rahul2", name: "Rahul Verma" }]);
    expect(r.assigneeId).toBeNull();
    expect(r.ambiguousAssignee).toBe("Rahul");
    expect(r.title).toBe("Login fix");
  });

  it("matches a project by name (longest first) and removes it from the title", () => {
    const r = parse("Website Redesign project mein footer links fix karna hai");
    expect(r).toMatchObject({ projectId: "p-web2", title: "Footer links fix" });
    expect(parse("#Website homepage banner update karo").projectId).toBe("p-web");
    expect(parse("add homepage banner in Website").projectId).toBe("p-web");
  });

  it("self assignment and urgency", () => {
    const r = parse("Mujhe parson tak urgent tax report likhni hai");
    expect(r).toMatchObject({ assignSelf: true, priority: "HIGH", dueDate: "2026-12-06", title: "Tax report likhni" });
    expect(parse("Mujh ko kal call karna hai").assignSelf).toBe(true);
  });

  it("handles Devanagari keywords from speech-to-text", () => {
    const r = parse("Rahul को कल तक login bug fix करना है");
    expect(r).toMatchObject({ assigneeId: "u-rahul", dueDate: "2026-12-05", title: "Login bug fix" });
  });

  it("no due date / no assignee is fine", () => {
    expect(parse("Update the pricing page")).toMatchObject({ title: "Update the pricing page", dueDate: null, assigneeId: null });
  });

  it("errors when there is no title", () => {
    const r = parseTaskDraft("Rahul ko kal tak", { now: NOW, members, projects });
    expect("error" in r).toBe(true);
    expect("error" in parseTaskDraft("   ", { now: NOW, members })).toBe(true);
  });

  it("caps very long titles", () => {
    const r = parse(`fix ${"word ".repeat(100)}`);
    expect(r.title.length).toBeLessThanOrEqual(200);
  });
});

describe("extractNewTaskTrigger", () => {
  it.each([
    ["/task Rahul ko kal fix", "Rahul ko kal fix"],
    ["/task@TaskFlowBot call client", "call client"],
    ["task: pay rent", "pay rent"],
    ["Add task review PR", "review PR"],
    ["naya task invoice bhejna", "invoice bhejna"],
    ["/new", ""],
  ])("%s", (input, expected) => expect(extractNewTaskTrigger(input)).toBe(expected));

  it("is null for ordinary replies", () => {
    expect(extractNewTaskTrigger("done")).toBeNull();
    expect(extractNewTaskTrigger("1 blocked waiting on client")).toBeNull();
    expect(extractNewTaskTrigger("Rahul ko kal fix karna hai")).toBeNull();
  });
});
