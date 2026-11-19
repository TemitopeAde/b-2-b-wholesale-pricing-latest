import { items } from "@wix/data";
import { record, text, type RecordData } from "../backend/wholesale/types";
import {
  getCurrentMember,
  sendWholesaleApplicationReceipt,
  verifyApplicationVat,
} from "../backend/pricing.client";
import { z } from "zod";
import { isValidPhone } from "./phone";

const COLLECTION = "@wd-strategies/wholesale-appllication/application";
export type SiteMember = {
  member: { _id?: string; contactId?: string; loginEmail?: string };
  contact?: {
    firstName?: string;
    lastName?: string;
    company?: string;
    emails?: { email: string; primary?: boolean }[];
    phones?: { phone: string; primary?: boolean }[];
  };
};

export function normalizeMember(value: unknown): SiteMember | null {
  const response = record(value);
  const member = record(response["member"] ?? value);
  if (!member["_id"]) return null;
  const contact = record(member["contact"] ?? response["contact"]);
  const emails = Array.isArray(contact["emails"]) ? contact["emails"] : [];
  const phones = Array.isArray(contact["phones"]) ? contact["phones"] : [];
  return {
    member: {
      _id: text(member["_id"]),
      contactId: text(member["contactId"]),
      loginEmail: text(member["loginEmail"]),
    },
    contact: {
      firstName: text(contact["firstName"]),
      lastName: text(contact["lastName"]),
      company: text(contact["company"]),
      emails: emails.map((email) =>
        typeof email === "string"
          ? { email }
          : {
              email: text(record(email)["email"]),
              primary: record(email)["primary"] === true,
            },
      ),
      phones: phones.map((phone) =>
        typeof phone === "string"
          ? { phone }
          : {
              phone: text(record(phone)["phone"]),
              primary: record(phone)["primary"] === true,
            },
      ),
    },
  };
}

// Same lookup as the Wholesale Application Form widget: the app backend reads the
// session member server-side. The direct browser call to @wix/members left the email
// empty for a logged-in member in the Editor component.
export async function loadSiteMember(): Promise<SiteMember | null> {
  return normalizeMember(await getCurrentMember());
}

export type SiteFormErrors = {
  contactName?: string;
  email?: string;
  phone?: string;
  website?: string;
};
type SiteFormData = {
  contactName: string;
  email: string;
  phone: string;
  website?: string;
};

const isWebsite = (value: string) => {
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    return /^https?:$/.test(url.protocol) && url.hostname.includes(".");
  } catch {
    return false;
  }
};

/** Zod schema for the application form; hidden fields are not validated. */
export function siteFormSchema(
  visible: { contactName: boolean; email: boolean; phone: boolean; website?: boolean },
  messages: Record<string, string>,
) {
  const skip = z.string().optional();
  return z.object({
    contactName: visible.contactName
      ? z.string().trim().min(1, messages["nameRequired"])
      : skip,
    email: visible.email
      ? z
          .string()
          .trim()
          .min(1, messages["emailRequired"])
          .email(messages["emailInvalid"])
      : skip,
    phone: visible.phone
      ? z
          .string()
          .trim()
          .min(1, messages["phoneRequired"])
          .refine(isValidPhone, messages["phoneInvalid"])
      : skip,
    website: visible.website
      ? z
          .string()
          .trim()
          .refine((value) => !value || isWebsite(value), messages["websiteInvalid"])
          .optional()
      : skip,
  });
}

export function validateSiteForm(
  data: SiteFormData,
  visible: { contactName: boolean; email: boolean; phone: boolean; website?: boolean },
  messages: Record<string, string>,
): SiteFormErrors {
  const result = siteFormSchema(visible, messages).safeParse(data);
  if (result.success) return {};
  const errors: SiteFormErrors = {};
  for (const issue of result.error.issues) {
    const key = issue.path[0] as keyof SiteFormErrors;
    errors[key] ??= issue.message;
  }
  return errors;
}

export async function findExistingApplication(
  member: SiteMember | null,
): Promise<RecordData | null> {
  if (!member?.member._id) return null;
  const byMember = items.query(COLLECTION).eq("memberId", member.member._id);
  const email = member.member.loginEmail;
  const query = email
    ? byMember.or(items.query(COLLECTION).eq("email", email))
    : byMember;
  const result = await query
    .descending("submissionDate")
    .limit(1)
    .find({ consistentRead: true });
  return result.items[0] ? record(result.items[0]) : null;
}

export async function submitSiteApplication(
  input: object,
  member: SiteMember | null,
): Promise<RecordData> {
  if (!member?.member._id || !member.member.loginEmail)
    throw new Error("Sign in before applying for wholesale access.");
  if (await findExistingApplication(member))
    throw new Error("You already have a wholesale application.");
  const data = record(input);
  const cleaned = Object.fromEntries(
    Object.entries(data).filter(([, value]) =>
      typeof value === "string"
        ? value.trim()
        : Array.isArray(value) && value.length,
    ),
  );
  let saved = record(
    await items.insert(COLLECTION, {
      ...cleaned,
      interestedProducts: Array.isArray(data["interestedProducts"])
        ? data["interestedProducts"].join(", ")
        : data["interestedProducts"],
      email: member.member.loginEmail,
      memberId: member.member._id,
      contactId: member.member.contactId || null,
      memberEmail: member.member.loginEmail,
      memberData: JSON.stringify(member),
      status: "pending",
      submissionDate: new Date().toISOString(),
    }),
  );
  // Optional VIES auto-approval (no-op unless the owner enabled it). The application
  // is already saved, so a failure here only means it stays pending for review.
  try {
    const verified = await verifyApplicationVat(text(saved["_id"]));
    if (verified?.status) saved = { ...saved, status: verified.status };
  } catch (error) {
    console.error("Wholesale application saved, but VAT verification failed.", error);
  }
  try {
    const receipt = await sendWholesaleApplicationReceipt(
      member.member.loginEmail,
      member.member._id,
    );
    if (!(receipt as any)?.success) {
      console.error("Wholesale application saved, but its receipt email was not accepted.", receipt);
      return { ...saved, receiptEmailWarning: true };
    }
  } catch (error) {
    console.error("Wholesale application saved, but its receipt email failed.", error);
    return { ...saved, receiptEmailWarning: true };
  }
  return saved;
}
