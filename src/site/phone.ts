import { isValidPhoneNumber } from "libphonenumber-js/max";

/** True when the stored phone value (E.164 or "+code number") is a valid number for its country. */
export function isValidPhone(value: string): boolean {
  try {
    return isValidPhoneNumber(value);
  } catch {
    return false;
  }
}
