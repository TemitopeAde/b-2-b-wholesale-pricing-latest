import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  getCountries,
  getCountryCallingCode,
  parsePhoneNumberFromString,
  getExampleNumber,
  type CountryCode,
} from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import styles from "./phone-field.module.css";

const COUNTRIES = getCountries();

const flag = (country: string) =>
  String.fromCodePoint(
    ...[...country.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65),
  );

/** A locale Intl accepts; editor previews can pass malformed values. */
function safeLocale(locale: string): string {
  try {
    return Intl.getCanonicalLocales(locale)[0] || "en";
  } catch {
    return "en";
  }
}

function countryNames(locale: string): (code: string) => string {
  try {
    const names = new Intl.DisplayNames([locale, "en"], { type: "region" });
    return (code) => names.of(code) || code;
  } catch {
    return (code) => code;
  }
}

/** The site owner's chosen starting country, or US when unset or unknown. */
function startCountry(country?: string): CountryCode {
  const code = country?.trim().toUpperCase();
  return code && (COUNTRIES as string[]).includes(code)
    ? (code as CountryCode)
    : "US";
}

/** Splits a stored phone value into the dropdown country and the typed number. */
function split(value: string, fallback: CountryCode) {
  const parsed = value ? parsePhoneNumberFromString(value, fallback) : undefined;
  if (parsed?.country)
    return { country: parsed.country, national: parsed.formatNational() };
  // Keep unparseable text as typed, minus a leading "+<calling code>" we added.
  const code = `+${getCountryCallingCode(fallback)}`;
  const national = value.startsWith(code) ? value.slice(code.length) : value;
  return { country: fallback, national: national.trim() };
}

/** Joins the dropdown country and the typed number into one stored value (E.164 when valid). */
function join(country: CountryCode, national: string) {
  if (!national.trim()) return "";
  const parsed = parsePhoneNumberFromString(national, country);
  if (parsed?.isValid()) return parsed.number;
  // Invalid input still carries its country so validation can report it.
  return national.trim().startsWith("+")
    ? national.trim()
    : `+${getCountryCallingCode(country)} ${national.trim()}`;
}


type PhoneFieldProps = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  locale?: string;
  countryLabel?: string;
  /** Country the dropdown starts on (ISO code, e.g. "AU"); US when unset. */
  defaultCountry?: string;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  /** Props for the country box (class names, styles from the host form). */
  countryProps?: React.HTMLAttributes<HTMLDivElement>;
  /** Props for the number input (class names, styles from the host form). */
  inputProps?: React.InputHTMLAttributes<HTMLInputElement>;
};

export function PhoneField({
  id,
  value,
  onChange,
  locale = "en",
  countryLabel = "Country code",
  defaultCountry,
  placeholder,
  disabled,
  invalid,
  describedBy,
  countryProps,
  inputProps,
}: PhoneFieldProps) {
  const fallback = startCountry(defaultCountry);
  const [state, setState] = useState(() => split(value, fallback));
  const emitted = useRef(value);

  // Follow the setting while nothing is typed (e.g. the owner changes it in the editor).
  useEffect(() => {
    setState((previous) =>
      previous.national ? previous : { ...previous, country: fallback },
    );
  }, [fallback]);

  // Re-split when the value changes from outside (e.g. member prefill or reset).
  useEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    setState((previous) =>
      value ? split(value, previous.country) : { ...previous, national: "" },
    );
  }, [value]);

  const options = useMemo(() => {
    const safe = safeLocale(locale);
    const name = countryNames(safe);
    return COUNTRIES.map((code) => ({
      code,
      name: name(code),
      dial: getCountryCallingCode(code),
    })).sort((a, b) => a.name.localeCompare(b.name, safe));
  }, [locale]);

  function change(country: CountryCode, national: string) {
    setState({ country, national });
    const next = join(country, national);
    emitted.current = next;
    onChange(next);
  }

  const example =
    placeholder ??
    getExampleNumber(state.country, examples)?.formatNational() ??
    "";

  return (
    <div className={styles.phone}>
      <div
        {...countryProps}
        className={[styles.country, countryProps?.className]
          .filter(Boolean)
          .join(" ")}
        data-invalid={invalid || undefined}
      >
        <span className={styles.countryValue} aria-hidden="true">
          <span className={styles.flag}>{flag(state.country)}</span>+
          {getCountryCallingCode(state.country)}
        </span>
        <select
          id={`${id}-country`}
          aria-label={countryLabel}
          className={styles.countrySelect}
          value={state.country}
          disabled={disabled}
          onChange={(event) =>
            change(event.target.value as CountryCode, state.national)
          }
        >
          {options.map((option) => (
            <option key={option.code} value={option.code}>
              {`${flag(option.code)} ${option.name} (+${option.dial})`}
            </option>
          ))}
        </select>
      </div>
      <input
        {...inputProps}
        id={id}
        type="tel"
        inputMode="tel"
        autoComplete="tel-national"
        placeholder={example}
        value={state.national}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(event) =>
          change(state.country, event.target.value.replace(/[^\d\s()+\-.]/g, ""))
        }
        className={[styles.number, inputProps?.className]
          .filter(Boolean)
          .join(" ")}
      />
    </div>
  );
}

/** Every selectable country, for settings panels: [ISO code, "🇦🇺 Australia (+61)"]. */
export function phoneCountryOptions(locale = "en"): [string, string][] {
  const name = countryNames(safeLocale(locale));
  return [...COUNTRIES]
    .sort((a, b) => name(a).localeCompare(name(b)))
    .map((code) => [code, `${flag(code)} ${name(code)} (+${getCountryCallingCode(code)})`]);
}
