import { afterEach, describe, expect, it, vi } from "vitest";
import { createApplicationWorkflows } from "../../src/backend/wholesale/applications";
import { checkVies, parseVatNumber } from "../../src/backend/wholesale/vies";
import {
  COLLECTIONS,
  type RecordData,
  type WorkflowDependencies,
} from "../../src/backend/wholesale/types";

describe("parseVatNumber", () => {
  it("reads the country prefix and strips separators", () => {
    expect(parseVatNumber("it 123.456.789-01")).toEqual({ countryCode: "IT", vatNumber: "12345678901" });
    expect(parseVatNumber("DE123456789")).toEqual({ countryCode: "DE", vatNumber: "123456789" });
  });
  it("maps GR to the VIES code EL", () => {
    expect(parseVatNumber("GR123456789")).toEqual({ countryCode: "EL", vatNumber: "123456789" });
  });
  it("uses the default country for bare numbers", () => {
    expect(parseVatNumber("12345678901", "IT")).toEqual({ countryCode: "IT", vatNumber: "12345678901" });
    expect(parseVatNumber("12345678901")).toBeNull();
  });
  it("rejects non-EU and empty numbers", () => {
    expect(parseVatNumber("GB123456789")).toBeNull();
    expect(parseVatNumber("US123", "IT")).toBeNull();
    expect(parseVatNumber("  ", "IT")).toBeNull();
  });
});

describe("checkVies", () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (body: unknown, status = 200) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it("returns valid with the registered name and address", async () => {
    respond({ isValid: true, userError: "VALID", name: "ACME SRL", address: "VIA ROMA 1" });
    expect(await checkVies({ countryCode: "IT", vatNumber: "1" })).toEqual({
      status: "valid", name: "ACME SRL", address: "VIA ROMA 1",
    });
  });
  it("drops the placeholder name some states return", async () => {
    respond({ isValid: true, userError: "VALID", name: "---", address: "---" });
    expect(await checkVies({ countryCode: "DE", vatNumber: "1" })).toEqual({ status: "valid" });
  });
  it("returns invalid only when VIES says so", async () => {
    respond({ isValid: false, userError: "INVALID" });
    expect((await checkVies({ countryCode: "IT", vatNumber: "1" })).status).toBe("invalid");
  });
  it("treats registry outages and network failures as unavailable", async () => {
    respond({ isValid: false, userError: "MS_UNAVAILABLE" });
    expect(await checkVies({ countryCode: "IT", vatNumber: "1" })).toEqual({
      status: "unavailable", error: "MS_UNAVAILABLE",
    });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    expect((await checkVies({ countryCode: "IT", vatNumber: "1" })).status).toBe("unavailable");
  });
});

function fixture(options: { autoApprove?: boolean; applications?: RecordData[]; vies?: RecordData } = {}) {
  const store = new Map<string, RecordData[]>([
    [COLLECTIONS.applications, options.applications ?? [
      { _id: "a", email: "a@example.com", status: "pending", contactId: "c", taxId: "IT12345678901" },
    ]],
    [COLLECTIONS.configuration, [{
      notificationSettings: { approvalEmails: true },
      vatSettings: { autoApprove: options.autoApprove ?? true, defaultCountry: "IT" },
    }]],
  ]);
  const deps = {
    list: vi.fn(async (c: string) => structuredClone(store.get(c) || [])),
    get: vi.fn(async (c: string, id: string) => {
      const found = store.get(c)?.find((item) => item["_id"] === id);
      if (!found) throw new Error("Missing record");
      return structuredClone(found);
    }),
    update: vi.fn(async (c: string, data: RecordData) => {
      store.set(c, (store.get(c) || []).map((item) => (item["_id"] === data["_id"] ? data : item)));
      return data;
    }),
    getContact: vi.fn(async () => ({ _id: "c", revision: 1 })),
    findContact: vi.fn(async () => ({ _id: "c", revision: 1 })),
    resolveMember: vi.fn(async () => null),
    updateContact: vi.fn(async () => ({})),
    revokeMember: vi.fn(async () => ({ success: true })),
    notify: vi.fn(async () => ({ success: true })),
    checkVat: vi.fn(async () => options.vies ?? { status: "valid", name: "ACME SRL" }),
  } as unknown as WorkflowDependencies;
  const application = () => store.get(COLLECTIONS.applications)!.find((item) => item["_id"] === "a")!;
  return { deps, application, workflows: createApplicationWorkflows(deps) };
}

describe("verifyApplicationVat", () => {
  it("does nothing while the setting is off", async () => {
    const { deps, application, workflows } = fixture({ autoApprove: false });
    await workflows.verifyApplicationVat("a");
    expect(deps.checkVat).not.toHaveBeenCalled();
    expect(application()["status"]).toBe("pending");
  });
  it("approves through the normal review path when VIES confirms the number", async () => {
    const { deps, application, workflows } = fixture();
    const result = await workflows.verifyApplicationVat("a");
    expect(deps.checkVat).toHaveBeenCalledWith({ countryCode: "IT", vatNumber: "12345678901" });
    expect(deps.updateContact).toHaveBeenCalledWith("c", 1, true);
    expect(deps.notify).toHaveBeenCalledWith("a@example.com", "approved");
    expect(result.data?.["status"]).toBe("approved");
    expect(application()).toMatchObject({
      status: "approved",
      vatCheck: { status: "valid", vatId: "IT12345678901", name: "ACME SRL" },
    });
  });
  it.each(["invalid", "unavailable"])("leaves %s results pending for review", async (status) => {
    const { deps, application, workflows } = fixture({ vies: { status } });
    await workflows.verifyApplicationVat("a");
    expect(deps.updateContact).not.toHaveBeenCalled();
    expect(application()).toMatchObject({ status: "pending", vatCheck: { status } });
  });
  it("retries an unavailable check but not a settled one", async () => {
    const { deps, workflows } = fixture({ vies: { status: "invalid" } });
    await workflows.verifyApplicationVat("a");
    await workflows.verifyApplicationVat("a");
    expect(deps.checkVat).toHaveBeenCalledTimes(1);
    const outage = fixture({ vies: { status: "unavailable" } });
    await outage.workflows.verifyApplicationVat("a");
    await outage.workflows.verifyApplicationVat("a");
    expect(outage.deps.checkVat).toHaveBeenCalledTimes(2);
  });
  it("does not auto-approve a VAT number another application already uses", async () => {
    const { deps, application, workflows } = fixture({
      applications: [
        { _id: "a", email: "a@example.com", status: "pending", taxId: "12345678901" },
        { _id: "b", email: "b@example.com", status: "approved", taxId: "IT 123 456 789 01" },
      ],
    });
    await workflows.verifyApplicationVat("a");
    expect(deps.checkVat).not.toHaveBeenCalled();
    expect(application()).toMatchObject({ status: "pending", vatCheck: { status: "duplicate" } });
  });
  it("records a missing VAT number and never touches reviewed applications", async () => {
    const missing = fixture({ applications: [{ _id: "a", email: "a@example.com", status: "pending" }] });
    await missing.workflows.verifyApplicationVat("a");
    expect(missing.application()).toMatchObject({ status: "pending", vatCheck: { status: "missing" } });
    const rejected = fixture({ applications: [{ _id: "a", email: "a@example.com", status: "rejected", taxId: "IT1234567" }] });
    await rejected.workflows.verifyApplicationVat("a");
    expect(rejected.deps.checkVat).not.toHaveBeenCalled();
  });
});
