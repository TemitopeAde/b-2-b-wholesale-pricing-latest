import { applications } from "./runtime.server";
import { record, text, type RecordData } from "./types";

// Form fields a visitor may send. Anything else (status, memberId, contactId,
// submissionDate...) is dropped so a guest can't pre-approve or attach themselves
// to someone else's account.
const TEXT_FIELDS = [
  "businessName",
  "contactName",
  "email",
  "phone",
  "businessType",
  "yearsInBusiness",
  "annualRevenue",
  "numberOfLocations",
  "resaleCertificate",
  "taxId",
  "website",
  "hearAboutUs",
  "estimatedMonthlyVolume",
  "additionalInfo",
] as const;

const MAX_LENGTH = 2000;

/**
 * Saves a wholesale application from a visitor the site doesn't recognise as a member
 * (used by the Wholesale Request Form Editor component). It goes through the same
 * createApplication workflow as the dashboard: one application per email, and the
 * owner is notified. With no memberId, approval finds or creates the contact from
 * the email, which is why the form asks for the email the visitor logs in with.
 */
export async function submitGuestApplication(input: unknown): Promise<RecordData> {
  const data = record(input);
  const application: RecordData = {};
  for (const key of TEXT_FIELDS) {
    const value = text(data[key]).trim();
    if (value) application[key] = value.slice(0, MAX_LENGTH);
  }
  const products = Array.isArray(data["interestedProducts"])
    ? data["interestedProducts"].map((item) => text(item).trim()).filter(Boolean)
    : [];
  if (products.length)
    application["interestedProducts"] = products.join(", ").slice(0, MAX_LENGTH);

  if (!application["contactName"]) throw new Error("Contact name is required.");
  if (!application["phone"]) throw new Error("Phone number is required.");

  application["source"] = "guest";
  const result = await applications.createApplication(application);
  const saved = record(result.data);
  // Only what the form needs to show its status screen.
  return {
    _id: saved["_id"],
    status: saved["status"],
    submissionDate: saved["submissionDate"],
  };
}
