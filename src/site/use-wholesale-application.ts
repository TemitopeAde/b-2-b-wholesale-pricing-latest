import { useEffect, useRef, useState } from "react";
import { submitGuestApplication } from "../backend/pricing.client";
import {
  findExistingApplication,
  loadSiteMember,
  submitSiteApplication,
  type SiteMember,
} from "./wholesale-form";
import {
  errorMessage,
  record,
  text,
  type RecordData,
} from "../backend/wholesale/types";

export const emptyForm = {
  businessName: "",
  contactName: "",
  email: "",
  phone: "",
  businessType: "",
  yearsInBusiness: "",
  annualRevenue: "",
  numberOfLocations: "",
  resaleCertificate: "",
  taxId: "",
  website: "",
  hearAboutUs: "",
  interestedProducts: [] as string[],
  estimatedMonthlyVolume: "",
  additionalInfo: "",
};
export type ApplicationFormData = typeof emptyForm;

// The login email is what the member signs in with, so prefer it over contact emails.
export function memberEmail(member: SiteMember | null): string {
  return (
    member?.member.loginEmail ||
    member?.contact?.emails?.find((email) => email.primary)?.email ||
    ""
  ).trim();
}

export function useWholesaleApplication(enabled: boolean) {
  const [data, setData] = useState(emptyForm);
  const [member, setMember] = useState<SiteMember | null>(null);
  const [application, setApplication] = useState<RecordData | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const locked = useRef(false);

  useEffect(() => {
    const current = ++generation.current;
    setMember(null);
    setApplication(null);
    setSubmitted(false);
    setError("");
    setData(emptyForm);
    setLoading(enabled);
    if (enabled) {
      loadSiteMember()
        .then(async (member) => {
          if (generation.current !== current) return;
          const application = await findExistingApplication(member);
          if (generation.current !== current) return;
          setMember(member);
          setApplication(application);
          setData({
            ...emptyForm,
            // Same prefill as the Wholesale Application Form widget.
            email: memberEmail(member),
            businessName: member?.contact?.company || "",
            contactName: [member?.contact?.firstName, member?.contact?.lastName]
              .filter(Boolean)
              .join(" "),
            phone:
              member?.contact?.phones?.find((phone) => phone.primary)?.phone ||
              "",
          });
        })
        .catch((error) => {
          console.error("[wholesale-form] member load failed", error);
          if (generation.current === current) setError(errorMessage(error));
        })
        .finally(() => {
          if (generation.current === current) setLoading(false);
        });
    }
    return () => {
      generation.current++;
    };
  }, [enabled]);

  async function submit(input: ApplicationFormData = data) {
    if (
      !enabled ||
      loading ||
      application ||
      submitted ||
      locked.current ||
      error
    )
      return;
    locked.current = true;
    const current = generation.current;
    setSubmitting(true);
    try {
      // Recognised members save against their account. Anyone else is a guest: the
      // backend saves the typed email, and approval matches it to their contact.
      const saved = member?.member._id
        ? await submitSiteApplication(input, member)
        : record(await submitGuestApplication(input));
      if (generation.current === current) {
        setApplication(saved);
        setSubmitted(true);
      }
    } catch (error) {
      if (generation.current === current) setError(errorMessage(error));
    } finally {
      locked.current = false;
      if (generation.current === current) setSubmitting(false);
    }
  }
  return {
    data,
    setData,
    member,
    application,
    status: text(application?.["status"]),
    loading,
    submitting,
    submitted,
    error,
    submit,
  };
}
