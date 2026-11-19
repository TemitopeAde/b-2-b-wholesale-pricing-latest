import {
  COLLECTIONS,
  errorMessage,
  record,
  requireSuccess,
  text,
  type ApplicationStatus,
  type MutationResult,
  type RecordData,
  type WorkflowDependencies,
} from "./types";
import { createGroupWorkflows } from "./groups";
import { parseVatNumber, type VatNumber } from "./vies";

const vatKey = (vat: VatNumber) => `${vat.countryCode}${vat.vatNumber}`;

export function createApplicationWorkflows(deps: WorkflowDependencies) {
  const groups = createGroupWorkflows(deps);

  async function latestConfiguration(): Promise<RecordData | undefined> {
    return (await deps.list(COLLECTIONS.configuration))
      .filter((value) => value["notificationSettings"])
      .sort((a, b) =>
        String(b["_updatedDate"] || "").localeCompare(
          String(a["_updatedDate"] || ""),
        ),
      )[0];
  }

  async function notification(
    email: string,
    status: ApplicationStatus,
  ): Promise<string[]> {
    if (!email || status === "pending") return [];
    try {
      const config = await latestConfiguration();
      const settings = record(config?.["notificationSettings"]);
      if (
        settings[
          status === "approved" ? "approvalEmails" : "rejectionEmails"
        ] === false
      )
        return [];
      requireSuccess(await deps.notify(email, status));
      return [];
    } catch (error) {
      return [`Status saved; notification failed: ${errorMessage(error)}`];
    }
  }

  async function changeContact(
    contact: RecordData,
    status: ApplicationStatus,
    memberId?: string,
  ): Promise<string[]> {
    const revision = Number(contact["revision"]);
    if (!Number.isFinite(revision) || contact["revision"] == null)
      throw new Error("The contact has no valid revision.");
    requireSuccess(
      await deps.updateContact(
        text(contact["_id"]),
        revision,
        status === "approved",
      ),
    );
    if (status !== "approved") {
      try {
        requireSuccess(
          await deps.revokeMember(memberId, text(contact["_id"])),
        );
      } catch (error) {
        return [
          `Wholesale flag cleared; eligibility cleanup failed: ${errorMessage(error)}`,
        ];
      }
    }
    return [];
  }

  async function createApplication(input: RecordData): Promise<MutationResult> {
    const email = text(input["email"]).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new Error("A valid application email is required.");
    const existing = await deps.list(COLLECTIONS.applications);
    if (
      existing.some(
        (application) =>
          text(application["email"]).toLowerCase() === email ||
          (input["memberId"] && application["memberId"] === input["memberId"]),
      )
    ) {
      throw new Error("This customer already has a wholesale application.");
    }
    const saved = await deps.insert(COLLECTIONS.applications, {
      ...input,
      email,
      status: "pending",
      submissionDate: new Date().toISOString(),
    });
    const warnings: string[] = [];
    try {
      const config = await latestConfiguration();
      if (
        record(config?.["notificationSettings"])["customerRegistrations"] !==
        false
      ) {
        requireSuccess(await deps.notifyOwner(saved));
      }
    } catch (error) {
      warnings.push(
        `Application saved; owner notification failed: ${errorMessage(error)}`,
      );
    }
    return { success: true, data: saved, warnings };
  }

  async function reviewApplication(
    id: string,
    status: ApplicationStatus,
  ): Promise<MutationResult> {
    const application = await deps.get(COLLECTIONS.applications, id);
    const statusChanged = application["status"] !== status;
    let contact = text(application["contactId"])
      ? await deps.getContact(text(application["contactId"]))
      : null;
    if (!contact)
      contact = await deps.findContact(application, status === "approved");
    if (!contact && status === "approved")
      throw new Error(
        "No contact could be found or created for this application.",
      );
    const member = contact ? await deps.resolveMember(contact) : null;
    if (
      member &&
      application["memberId"] &&
      application["memberId"] !== member.id
    )
      throw new Error("The application member does not match its contact.");
    const memberId = member?.id || text(application["memberId"]);
    const cleanupWarnings: string[] = [];
    if (contact)
      cleanupWarnings.push(...(await changeContact(contact, status, memberId)));
    else if (memberId && status !== "approved") {
      try {
        requireSuccess(await deps.revokeMember(memberId));
      } catch (error) {
        cleanupWarnings.push(
          `Eligibility cleanup failed: ${errorMessage(error)}`,
        );
      }
    }
    let saved: RecordData;
    try {
      saved = await deps.update(COLLECTIONS.applications, {
        ...application,
        _id: id,
        status,
        contactId: text(contact?.["_id"]) || application["contactId"] || null,
        memberId: memberId || application["memberId"] || null,
      });
    } catch (error) {
      return {
        success: false,
        partial: Boolean(contact || memberId),
        error: `Customer access changed; application status could not be saved: ${errorMessage(error)}`,
      };
    }
    if (cleanupWarnings.length)
      return {
        success: false,
        partial: true,
        data: saved,
        warnings: cleanupWarnings,
      };
    return {
      success: true,
      data: saved,
      warnings: statusChanged
        ? await notification(text(application["email"]), status)
        : [],
    };
  }

  async function reviewApplications(ids: string[], status: ApplicationStatus) {
    const results = [];
    for (const id of new Set(ids)) {
      try {
        results.push({ id, ...(await reviewApplication(id, status)) });
      } catch (error) {
        results.push({ id, success: false, error: errorMessage(error) });
      }
    }
    const succeeded = results.filter((result) => result.success).length;
    return {
      success: succeeded === results.length,
      partial: succeeded > 0 && succeeded < results.length,
      results,
    };
  }

  /**
   * Optional VIES auto-approval (Settings > VAT verification). Runs after a site
   * submission: checks the application's VAT number and approves it through the
   * normal review path when VIES confirms it. Anything else leaves the application
   * pending for manual review. Safe to call again: settled checks are not repeated,
   * and only a check that VIES couldn't complete is retried.
   */
  async function verifyApplicationVat(id: string): Promise<MutationResult> {
    const application = await deps.get(COLLECTIONS.applications, id);
    if (application["status"] !== "pending")
      return { success: true, data: application };
    const settings = record(record(await latestConfiguration())["vatSettings"]);
    if (settings["autoApprove"] !== true)
      return { success: true, data: application };
    const previous = text(record(application["vatCheck"])["status"]);
    if (previous && previous !== "unavailable")
      return { success: true, data: application };

    const defaultCountry = text(settings["defaultCountry"]);
    const vat = parseVatNumber(text(application["taxId"]), defaultCountry);
    let vatCheck: RecordData;
    if (!vat) {
      vatCheck = { status: text(application["taxId"]) ? "unrecognized" : "missing" };
    } else {
      // VIES proves a number exists, not that the applicant owns it, so one VAT
      // number can only auto-approve one account.
      const others = await deps.list(COLLECTIONS.applications);
      const duplicate = others.some((other) => {
        if (other["_id"] === id || other["status"] === "rejected") return false;
        const otherVat = parseVatNumber(text(other["taxId"]), defaultCountry);
        return otherVat !== null && vatKey(otherVat) === vatKey(vat);
      });
      vatCheck = duplicate
        ? { status: "duplicate" }
        : { ...(await deps.checkVat(vat)) };
      vatCheck["vatId"] = vatKey(vat);
    }
    vatCheck["checkedAt"] = new Date().toISOString();

    const saved = await deps.update(COLLECTIONS.applications, {
      ...application,
      _id: id,
      vatCheck,
    });
    if (vatCheck["status"] !== "valid") return { success: true, data: saved };
    return reviewApplication(id, "approved");
  }

  async function updateCustomer(
    contactId: string,
    status: ApplicationStatus,
    groupIds?: string[],
  ): Promise<MutationResult> {
    const contact = await deps.getContact(contactId);
    const member = await deps.resolveMember(contact);
    if (groupIds?.length && !member)
      throw new Error(
        "The contact must have a site member account before joining access groups.",
      );
    if (status !== "approved" && groupIds?.length)
      throw new Error(
        "Only approved wholesale customers can join access groups.",
      );
    if (groupIds) {
      const availableGroups = await deps.list(COLLECTIONS.groups);
      if (
        groupIds.some(
          (id) => !availableGroups.some((group) => group["_id"] === id),
        )
      )
        throw new Error("An access group could not be found.");
    }
    const warnings = await changeContact(contact, status, member?.id);
    if (member && groupIds && status === "approved") {
      try {
        const result = await groups.setCustomerGroups(member, groupIds);
        warnings.push(
          ...(result.warnings || []),
          ...(result.error ? [result.error] : []),
        );
      } catch (error) {
        warnings.push(
          `Customer saved; group assignment failed: ${errorMessage(error)}`,
        );
      }
    }
    try {
      const applications = await deps.list(COLLECTIONS.applications);
      for (const application of applications) {
        if (
          application["contactId"] === contactId ||
          (member && application["memberId"] === member.id) ||
          text(application["email"]).toLowerCase() ===
            customerEmail(contact).toLowerCase()
        ) {
          await deps.update(COLLECTIONS.applications, {
            ...application,
            status,
            contactId,
          });
        }
      }
    } catch (error) {
      warnings.push(
        `Customer saved; application synchronization failed: ${errorMessage(error)}`,
      );
    }
    return {
      success: warnings.length === 0,
      partial: warnings.length > 0,
      data: {
        contactId,
        memberId: member?.id,
        status,
        accessGroupIds: groupIds,
      },
      warnings,
    };
  }

  return {
    createApplication,
    reviewApplication,
    reviewApplications,
    verifyApplicationVat,
    updateCustomer,
    notification,
  };
}

export function customerEmail(contact: RecordData): string {
  const value = record(contact["info"])["emails"];
  const emails = Array.isArray(value) ? value : record(value)["items"];
  return (
    text(record(contact["primaryInfo"])["email"]) ||
    (Array.isArray(emails) ? text(record(emails[0])["email"]) : "")
  );
}
