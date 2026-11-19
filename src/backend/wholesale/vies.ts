// EU VIES VAT number checks (free, no API key). VIES relays each request to the
// member state's own registry, which is regularly offline (often nights/weekends),
// so "unavailable" is a normal outcome and must never be read as "invalid".

const VIES_URL = "https://ec.europa.eu/taxation_customs/vies/rest-api/ms";
const TIMEOUT_MS = 8000;

// VIES uses EL for Greece and XI for Northern Ireland.
export const VIES_COUNTRIES = [
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "EL", "ES", "FI", "FR", "HR", "HU",
  "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK", "XI",
] as const;

export type VatNumber = { countryCode: string; vatNumber: string };
export type ViesStatus = "valid" | "invalid" | "unavailable";
export type ViesResult = {
  status: ViesStatus;
  name?: string;
  address?: string;
  /** VIES error code when the check could not be completed, e.g. MS_UNAVAILABLE. */
  error?: string;
};

/**
 * Splits a typed VAT number into VIES country code + number. Accepts "IT 123.456",
 * "it123456" or a bare number (uses defaultCountry). Returns null when no EU country applies.
 */
export function parseVatNumber(raw: string, defaultCountry = ""): VatNumber | null {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned) return null;
  let countryCode = defaultCountry.toUpperCase();
  let vatNumber = cleaned;
  const prefix = cleaned.slice(0, 2);
  if (/^[A-Z]{2}$/.test(prefix)) {
    countryCode = prefix === "GR" ? "EL" : prefix;
    vatNumber = cleaned.slice(2);
  }
  if (!(VIES_COUNTRIES as readonly string[]).includes(countryCode)) return null;
  if (!/^[A-Z0-9]{2,12}$/.test(vatNumber)) return null;
  return { countryCode, vatNumber };
}

function clean(value: unknown): string | undefined {
  const textValue = typeof value === "string" ? value.trim() : "";
  // VIES returns "---" when a member state withholds the name/address.
  return textValue && textValue !== "---" ? textValue : undefined;
}

export async function checkVies({ countryCode, vatNumber }: VatNumber): Promise<ViesResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(
      `${VIES_URL}/${encodeURIComponent(countryCode)}/vat/${encodeURIComponent(vatNumber)}`,
      { headers: { Accept: "application/json" }, signal: controller.signal },
    );
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return { status: "unavailable", error: `HTTP_${response.status}` };
    const code = typeof body["userError"] === "string" ? body["userError"] : "";
    if (body["isValid"] === true) {
      return { status: "valid", name: clean(body["name"]), address: clean(body["address"]) };
    }
    if (code === "INVALID" || code === "INVALID_INPUT") return { status: "invalid", error: code };
    // MS_UNAVAILABLE, TIMEOUT, MS_MAX_CONCURRENT_REQ, SERVICE_UNAVAILABLE, ...
    return { status: "unavailable", error: code || `HTTP_${response.status}` };
  } catch (error) {
    return {
      status: "unavailable",
      error: error instanceof Error && error.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR",
    };
  } finally {
    clearTimeout(timer);
  }
}
