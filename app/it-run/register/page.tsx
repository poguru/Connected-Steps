"use client";

import { useState, useEffect, useCallback, useRef, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import type { ItRunEventConfig, ItRunCategory } from "@/lib/it-run-types";
import {
  isValidEmail, parseCalendarDate, todayInIST, validateDateOfBirth,
  normalizeIndianPhone, normalizeIndianPhoneInput, prefillIndianMobile, emergencyMatchesMobile, formatCalendarDate,
} from "@/lib/it-run-validation";
import { decideUrlCategory, startsNewRegistration } from "@/lib/it-run-category-selection";
import { idUploadError, isStoredDocumentPath } from "@/lib/it-run-id-verification";
import { formatIst } from "@/lib/it-run-registration-window";
import { reportStage, reportFailure } from "@/lib/it-run-monitoring-client";
import { perksFor } from "@/lib/it-run-perks";
import { prepareCompanyIdFile } from "@/lib/it-run-company-id-upload";
import ItRunPerkIcons from "@/components/ItRunPerkIcons";
import type { FunnelStage } from "@/lib/it-run-monitoring";
import { IssueReportButton } from "@/components/ui/BugReportFab";
import { checkPersonName, checkBibName, bibNameHint, firstBibNameProblem, labelParticipantMessage } from "@/lib/it-run-name-validation";
import { normalizeAltEmail } from "@/lib/it-run-alt-email";
import { draftKeyOf, saveStatusFor, createMoveGate } from "@/lib/it-run-step-save";
import {
  countsFromCategoryIds, slotsFor, rebuildParticipants, primaryCategory, maxCountFor, seatsLeft, teamSize,
  bookingLines, bookingTotals, bookingSummary, type ParticipantSlot, type BookingLine,
} from "@/lib/it-run-booking";
import { payableCheckout } from "@/lib/it-run-checkout";
import { publishBottomBarHeight } from "@/lib/bottom-bar";
import {
  EventRegistrationHeader,
  CompactEventHeader,
  EventProgressIndicator,
  EventRegistrationShell,
  EventWatermark,
  EventSuccessScreen,
} from "@/app/it-run/components/EventBranding";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface Participant {
  firstName: string; lastName: string; bibName: string; gender: string;
  dob: string; email: string; altEmail: string; mobile: string;
  bloodGroup: string; emergencyName: string; emergencyPhone: string;
  companyName: string; employeeId: string;
  companyIdFile: File | null; companyIdUrl: string;
  /** When an ID is uploaded: a company ID (default) or a government-issued ID */
  idDocType?: "company" | "government";
  tshirtSize: string; medicalConditions: string; foodPreference: string;
  /** The category this participant is registered in. Each participant has their own. */
  categoryId: string;
}

type ParticipantErrors = Partial<Record<keyof Participant, string>>;

interface CouponData { id: string; code: string; discount: number; label: string }

interface DraftRecord {
  version?:          number;
  eventSlug?:        string;
  step:              number;
  participantSubIdx: number;
  selectedCatId:     string;
  participants:      Participant[];
  couponCode:        string;
  regId?:            string;
  regCode?:          string;
  participantIds?:   string[];
  regCouponCode?:    string | null;
  dashboardUrl?:     string;
  finalPrice?:       number;
  savedAt:           number;
  expiresAt?:        number;
  /** Set on resume when the browser copy is newer than the server copy. Its details are not saved yet. */
  unsavedLocal?:     boolean;
}

interface ProfileAutoFill {
  firstName: string; lastName: string; bibName?: string;
  mobile: string; dob: string; gender: string;
  bloodGroup: string; emergencyName: string; emergencyPhone: string;
  companyName: string; employeeId: string; tshirtSize: string;
  foodPreference: string; medicalConditions: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

// 6 visible progress steps — Confirm is gone, Participants/Verification replace it
const FLOW_STEPS = [
  { id: 1, label: "Category"     },
  { id: 2, label: "Participants" },
  { id: 3, label: "Verification" },
  { id: 4, label: "Review"       },
  { id: 5, label: "Coupon"       },
  { id: 6, label: "Payment"      },
];

// ─────────────────────────────────────────────────────────────────────────────
// Draft helpers
// ─────────────────────────────────────────────────────────────────────────────

const DRAFT_KEY    = "it_run_draft_v4:sprint-2"; // event-scoped; v4 adds eventSlug + version
const DRAFT_KEY_V3 = "it_run_draft_v3";          // legacy — read-only for migration
const DRAFT_TTL_MS = 4 * 60 * 60 * 1000;        // 4 hours (unchanged)
const DRAFT_TOKEN_KEY = "it_run_draft_token:sprint-2"; // browser copy of the server draft token (the server holds only its hash)

function stepLabel(s: number): string {
  const labels: Record<number, string> = {
    1: "Category", 2: "Participant Details", 3: "Company Verification",
    4: "Review", 5: "Coupon", 6: "Payment",
  };
  return labels[s] ?? "Registration";
}

function timeAgo(ms: number): string {
  const d = Date.now() - ms;
  if (d < 60_000)  return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} min ago`;
  return `${Math.floor(d / 3_600_000)}h ago`;
}

const BLOOD_GROUPS = ["A+","A-","B+","B-","AB+","AB-","O+","O-"];
const TSHIRT_SIZES = ["XS","S","M","L","XL","XXL","3XL"]; // adult fallback only
const FOOD_PREFS   = ["veg","non-veg","vegan"];

const emptyParticipant = (categoryId = ""): Participant => ({
  firstName: "", lastName: "", bibName: "", gender: "", dob: "", email: "", altEmail: "", mobile: "",
  bloodGroup: "", emergencyName: "", emergencyPhone: "",
  companyName: "", employeeId: "", companyIdFile: null, companyIdUrl: "",
  tshirtSize: "", medicalConditions: "", foodPreference: "veg",
  categoryId,
});

// ─────────────────────────────────────────────────────────────────────────────
// Design tokens
// ─────────────────────────────────────────────────────────────────────────────

const BG     = "#FFFFFF";
const ACCENT = "#e8620a";

const CARD_BASE: React.CSSProperties = {
  background: "#FFFFFF",
  border: "1px solid #E2E8F0",
  borderRadius: 16,
};

// 16px minimum prevents iOS Safari auto-zoom on focus
const INPUT_S: React.CSSProperties = {
  width: "100%", padding: "13px 14px", borderRadius: 10,
  background: "#F8FAFC", border: "1px solid #CBD5E1",
  color: "#0F172A", fontSize: 16, fontFamily: "inherit", outline: "none",
  boxSizing: "border-box" as const, transition: "border-color 0.2s",
  WebkitAppearance: "none" as const,
};

const INPUT_ERR: React.CSSProperties = {
  ...INPUT_S, borderColor: "rgba(220,38,38,0.5)", background: "rgba(220,38,38,0.04)",
};

// Field labels: navy and semibold, so every field name is readable at a glance
const LABEL_S: React.CSSProperties = {
  display: "block", fontSize: 12, fontWeight: 600, color: "#0F172A",
  letterSpacing: "0.04em", textTransform: "uppercase" as const, marginBottom: 6,
};

// 50px min-height = comfortable touch target
const BTN: React.CSSProperties = {
  padding: "14px 24px", borderRadius: 12, fontWeight: 700, fontSize: 15,
  cursor: "pointer", border: "none", fontFamily: "inherit",
  transition: "all 0.18s", display: "inline-flex", alignItems: "center", gap: 8,
  minHeight: 50,
};
const BTN_PRIMARY: React.CSSProperties = { ...BTN, background: ACCENT, color: "#fff" };
const BTN_GHOST: React.CSSProperties   = {
  ...BTN, background: "transparent", color: "#64748B",
  border: "1px solid #CBD5E1",
};

const BTN_EDIT: React.CSSProperties = {
  padding: "5px 12px", borderRadius: 7, fontWeight: 600, fontSize: 11,
  cursor: "pointer", border: "1px solid #CBD5E1",
  background: "transparent", color: "#64748B",
  fontFamily: "inherit", letterSpacing: "0.05em", textTransform: "uppercase" as const,
  transition: "all 0.15s", flexShrink: 0,
};

// ─────────────────────────────────────────────────────────────────────────────
// Razorpay loader
// ─────────────────────────────────────────────────────────────────────────────

declare global {
  interface Window { Razorpay: new (opts: Record<string, unknown>) => { open(): void } }
}

function loadRazorpay(): Promise<void> {
  return new Promise<void>(res => {
    if (typeof window !== "undefined" && window.Razorpay) { res(); return; }
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = () => res();
    document.head.appendChild(s);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// ProgressStepper — minimal bar + "Step X of 6 · Label" readable on 320px
// ─────────────────────────────────────────────────────────────────────────────

function ProgressStepper({
  step, participantSubIdx, participantCount,
}: {
  step: number;
  participantSubIdx?: number;
  participantCount?: number;
}) {
  const total  = FLOW_STEPS.length;
  const capped = Math.min(step, total);
  const pct    = ((capped - 1) / (total - 1)) * 100;
  const label  = FLOW_STEPS.find(s => s.id === capped)?.label ?? "";
  const showSub = step === 2 && participantCount && participantCount > 1;

  return (
    <div style={{ marginBottom: 28 }}>
      {/* Track */}
      <div style={{
        height: 3, background: "#E2E8F0",
        borderRadius: 2, marginBottom: 10, overflow: "hidden",
      }}>
        <div style={{
          height: "100%", width: `${pct}%`,
          background: `linear-gradient(90deg, ${ACCENT}cc, ${ACCENT})`,
          transition: "width 0.45s cubic-bezier(.4,0,.2,1)", borderRadius: 2,
        }} />
      </div>

      {/* Label row */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <span style={{ fontSize: 11, color: "#64748B", fontWeight: 600 }}>
            Step {capped} of {total}
          </span>
          <span style={{ color: "#64748B", fontSize: 11 }}>·</span>
          <span style={{ fontSize: 11, color: "#64748B", fontWeight: 700, letterSpacing: "0.04em" }}>
            {label}
          </span>
          {showSub && (
            <span style={{
              fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20,
              background: `${ACCENT}18`, color: "#C2410C", letterSpacing: "0.04em", marginLeft: 4,
            }}>
              {(participantSubIdx ?? 0) + 1} of {participantCount}
            </span>
          )}
        </div>

        {/* Mini dot trail */}
        <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
          {FLOW_STEPS.map(s => (
            <div key={s.id} style={{
              width: s.id === capped ? 20 : 6,
              height: 6, borderRadius: 3,
              background: s.id < capped ? ACCENT : s.id === capped ? ACCENT : "#E2E8F0",
              transition: "all 0.3s",
            }} />
          ))}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Field — labeled form control wrapper
// ─────────────────────────────────────────────────────────────────────────────

function Field({
  label, error, required, optional, hint, children,
}: {
  label: string; error?: string; required?: boolean; optional?: boolean;
  hint?: string; children: React.ReactNode;
}) {
  return (
    <div data-field-error={error ? "true" : undefined} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <label style={LABEL_S}>
        {label}
        {required && <span style={{ color: "#C2410C", marginLeft: 3 }}>*</span>}
        {optional && <span style={{ color: "#64748B", marginLeft: 4, fontWeight: 400 }}>optional</span>}
      </label>
      {children}
      {hint  && !error && <span style={{ fontSize: 11, color: "#64748B", lineHeight: 1.4 }}>{hint}</span>}
      {error && <span style={{ fontSize: 11, color: "#DC2626", lineHeight: 1.4 }}>{error}</span>}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SectionHeader — field group label
// ─────────────────────────────────────────────────────────────────────────────

function SectionHeader({ label }: { label: string }) {
  return (
    <div style={{
      fontSize: 10, color: "#64748B", fontWeight: 700,
      textTransform: "uppercase" as const, letterSpacing: "0.12em",
      borderBottom: "1px solid #F8FAFC",
      paddingBottom: 7, marginBottom: 14, marginTop: 2,
    }}>
      {label}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ParticipantForm — one participant, grouped fields, collapsible optional section
// ─────────────────────────────────────────────────────────────────────────────

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Day, month and year pickers. The year can only be chosen from a fixed range, so it never runs past four digits. */
function DobPicker({ value, onChange, inputStyle, maxYear }: { value: string; onChange: (v: string) => void; inputStyle: React.CSSProperties; maxYear: number }) {
  const [partial, setPartial] = useState({ y: "", m: "", d: "" });
  const parsed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const current = parsed ? { y: parsed[1], m: parsed[2], d: parsed[3] } : partial;
  const daysIn = (y: string, m: string) => (y && m ? new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate() : 31);
  const maxDay = daysIn(current.y, current.m);

  function change(part: "y" | "m" | "d", raw: string) {
    const next = { ...current, [part]: raw };
    // A day beyond the end of the chosen month is brought back to the last day
    if (next.d && Number(next.d) > daysIn(next.y, next.m)) next.d = String(daysIn(next.y, next.m)).padStart(2, "0");
    setPartial(next);
    onChange(next.y && next.m && next.d ? `${next.y}-${next.m}-${next.d}` : "");
  }

  const style = { ...inputStyle, flex: 1, minWidth: 0 };
  const years: number[] = [];
  for (let y = maxYear; y >= 1930; y--) years.push(y);
  return (
    <div style={{ display: "flex", gap: 8 }}>
      <select aria-label="Day" style={{ ...style, flex: "0 0 30%" }} value={current.d}
        onChange={e => change("d", e.target.value)}>
        <option value="">Day</option>
        {Array.from({ length: maxDay }, (_, i) => String(i + 1).padStart(2, "0")).map(d => <option key={d} value={d}>{Number(d)}</option>)}
      </select>
      <select aria-label="Month" style={{ ...style, flex: "1 1 40%" }} value={current.m}
        onChange={e => change("m", e.target.value)}>
        <option value="">Month</option>
        {MONTH_NAMES.map((name, i) => <option key={name} value={String(i + 1).padStart(2, "0")}>{name}</option>)}
      </select>
      <select aria-label="Year" style={{ ...style, flex: "0 0 30%" }} value={current.y}
        onChange={e => change("y", e.target.value)}>
        <option value="">Year</option>
        {years.map(y => <option key={y} value={String(y)}>{y}</option>)}
      </select>
    </div>
  );
}

function ParticipantForm({
  participantLabel, roleLabel, data, onChange, errors, isChild, tshirtSizes, indexOfTotal, onNameBlur,
}: {
  participantLabel: string;
  roleLabel: string;
  data: Participant;
  onChange: (field: keyof Participant, val: string | File | null) => void;
  errors: ParticipantErrors;
  isChild: boolean;
  tshirtSizes: string[];
  indexOfTotal: string; // e.g. "1 of 2"
  onNameBlur?: (field: "firstName" | "lastName" | "bibName" | "emergencyName") => void;
}) {

  const inp = (field: keyof Participant, hasErr: boolean) =>
    hasErr ? INPUT_ERR : INPUT_S;

  return (
    <div>
      {/* Participant identity header */}
      <div style={{
        display: "flex", alignItems: "center", gap: 10,
        marginBottom: 24, paddingBottom: 16,
        borderBottom: "1px solid #F8FAFC",
      }}>
        <div style={{
          width: 36, height: 36, borderRadius: "50%", flexShrink: 0,
          background: `${ACCENT}18`, border: `1.5px solid ${ACCENT}50`,
          display: "flex", alignItems: "center", justifyContent: "center",
          fontSize: 12, fontWeight: 800, color: "#C2410C",
        }}>
          {indexOfTotal.split(" ")[0]}
        </div>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700, color: "#0F172A", lineHeight: 1.2 }}>
            {participantLabel}
          </div>
          <div style={{ fontSize: 11, color: "#64748B", marginTop: 2, letterSpacing: "0.04em" }}>
            {roleLabel}
          </div>
        </div>
      </div>

      {/* ── Section: Identity ── */}
      <SectionHeader label={isChild ? "About the Child" : "About You"} />

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 14 }}>
        <Field label="First Name" error={errors.firstName} required>
          <input style={inp("firstName", !!errors.firstName)} value={data.firstName}
            onChange={e => onChange("firstName", e.target.value)} onBlur={() => onNameBlur?.("firstName")}
            placeholder="First name" autoComplete="given-name" />
        </Field>
        <Field label="Last Name" error={errors.lastName} required>
          <input style={inp("lastName", !!errors.lastName)} value={data.lastName}
            onChange={e => onChange("lastName", e.target.value)} onBlur={() => onNameBlur?.("lastName")}
            placeholder="Last name" autoComplete="family-name" />
        </Field>
      </div>

      <div style={{ marginBottom: 14 }}>
        <Field label="BIB Name" error={errors.bibName} required
          hint={bibNameHint(data.bibName).tone === "ok" ? bibNameHint(data.bibName).text : "This name will be printed on your race BIB. Letters, spaces, hyphens, apostrophes and full stops only."}>
          {/* Stored as typed. Capitals are shown with CSS: rewriting the value on each keystroke breaks Android keyboard input. The server uppercases it on save. */}
          <input style={{ ...inp("bibName", !!errors.bibName), textTransform: "uppercase" }} value={data.bibName}
            onChange={e => onChange("bibName", e.target.value)} onBlur={() => onNameBlur?.("bibName")}
            placeholder="Name for BIB (e.g., PAVAN or P.KALYAN)" />
        </Field>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 14 }}>
        <Field label="Gender" error={errors.gender} required>
          <select style={inp("gender", !!errors.gender)} value={data.gender}
            onChange={e => onChange("gender", e.target.value)}>
            <option value="">Select</option>
            <option value="male">Male</option>
            <option value="female">Female</option>
            <option value="other">Other / Non-binary</option>
            <option value="prefer_not">Prefer not to say</option>
          </select>
        </Field>
        <Field label="Date of Birth" error={errors.dob} required
          hint={isChild ? "Must be 15 years or younger" : undefined}>
          <DobPicker value={data.dob} inputStyle={inp("dob", !!errors.dob)} maxYear={todayInIST().year}
            onChange={v => onChange("dob", v)} />
        </Field>
      </div>

      {/* ── Section: Contact ── */}
      <SectionHeader label="Contact" />

      <div style={{ display: "grid", gridTemplateColumns: isChild ? "1fr" : "1fr 1fr", gap: 14, marginBottom: 14 }}>
        {!isChild && (
          <Field label="Email" error={errors.email} required hint="Your QR code and confirmation will be sent here — double-check before continuing">
            <input style={inp("email", !!errors.email)} type="email" value={data.email}
              onChange={e => onChange("email", e.target.value)}
              placeholder="your@email.com" autoComplete="email" />
          </Field>
        )}
        <Field label="Alternative email" error={errors.altEmail} optional hint="Use a personal email address if your company email blocks event updates or confirmation emails.">
          <input style={inp("altEmail", !!errors.altEmail)} type="email" value={data.altEmail}
            onChange={e => onChange("altEmail", e.target.value)}
            placeholder="personal@email.com" autoComplete="off" />
        </Field>
        <Field label="Mobile" error={errors.mobile} required hint="10-digit Indian number">
          <input style={inp("mobile", !!errors.mobile)} type="tel" value={data.mobile}
            onChange={e => onChange("mobile", normalizeIndianPhoneInput(e.target.value))}
            placeholder="9XXXXXXXXX" inputMode="numeric" autoComplete="tel-national" />
        </Field>
      </div>

      {/* ── Section: Race Details ── */}
      <SectionHeader label="Race Details" />

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 14 }}>
        <Field label="Blood Group" error={errors.bloodGroup} required>
          <select style={inp("bloodGroup", !!errors.bloodGroup)} value={data.bloodGroup}
            onChange={e => onChange("bloodGroup", e.target.value)}>
            <option value="">Select</option>
            {BLOOD_GROUPS.map(g => <option key={g} value={g}>{g}</option>)}
          </select>
        </Field>
        <Field label="T-Shirt Size" error={errors.tshirtSize} required
          hint={isChild ? "Child sizes (age-appropriate)" : undefined}>
          <select style={inp("tshirtSize", !!errors.tshirtSize)} value={data.tshirtSize}
            onChange={e => onChange("tshirtSize", e.target.value)}>
            <option value="">Select size</option>
            {tshirtSizes.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </Field>
      </div>

      {/* ── Section: Emergency & Company (non-child only, all required) ── */}
      {!isChild && (
        <>
          <SectionHeader label="Emergency Contact" />
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 14 }}>
            <Field label="Contact Name" error={errors.emergencyName} required>
              <input style={inp("emergencyName", !!errors.emergencyName)} value={data.emergencyName}
                onChange={e => onChange("emergencyName", e.target.value)} onBlur={() => onNameBlur?.("emergencyName")}
                placeholder="Person to call" />
            </Field>
            <Field label="Contact Phone" error={errors.emergencyPhone} required>
              <input style={inp("emergencyPhone", !!errors.emergencyPhone)} type="tel"
                value={data.emergencyPhone}
                onChange={e => onChange("emergencyPhone", normalizeIndianPhoneInput(e.target.value))}
                placeholder="Emergency number" inputMode="numeric" />
            </Field>
          </div>

          <SectionHeader label="Company" />
          <div style={{ marginBottom: 14 }}>
            <Field label="Company Name" error={errors.companyName} required>
              <input style={inp("companyName", !!errors.companyName)} value={data.companyName}
                onChange={e => onChange("companyName", e.target.value)}
                placeholder="Your employer or company" autoComplete="organization" />
            </Field>
          </div>

        </>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PriceBar — sticky bottom bar shown from step 2 onwards
// ─────────────────────────────────────────────────────────────────────────────

function PriceBar({
  categoryName, color, finalPrice, couponApplied, step, participantSubIdx, participantCount,
}: {
  categoryName: string;
  color: string;
  finalPrice: number;
  couponApplied: boolean;
  step: number;
  participantSubIdx: number;
  participantCount: number;
}) {
  // The runners actually entered decide whether the per-participant navigation shows (individual categories allow several)
  const showSubStep = step === 2 && participantCount > 1;

  return (
    <div style={{
      position: "fixed", bottom: 0, left: 0, right: 0, zIndex: 90,
      background: "rgba(255,255,255,0.97)", backdropFilter: "blur(20px)",
      borderTop: "1px solid #E2E8F0",
      padding: `12px clamp(1rem,4vw,2rem) calc(12px + env(safe-area-inset-bottom, 0px))`,
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
        <div style={{ width: 7, height: 7, borderRadius: "50%", background: color, flexShrink: 0 }} />
        <span style={{
          fontSize: 13, color: "#64748B", fontWeight: 600,
          overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const,
        }}>
          {categoryName}
        </span>
        {showSubStep && (
          <span style={{
            fontSize: 10, color: "#C2410C", fontWeight: 700, flexShrink: 0,
            background: `${ACCENT}15`, padding: "2px 7px", borderRadius: 10,
          }}>
            {participantSubIdx + 1} / {participantCount}
          </span>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        <IssueReportButton />
        {couponApplied && (
          <span style={{
            fontSize: 10, color: "#059669", background: "rgba(5,150,105,0.08)",
            border: "1px solid rgba(5,150,105,0.2)",
            padding: "2px 8px", borderRadius: 6,
          }}>
            Coupon applied
          </span>
        )}
        <span style={{ fontSize: 18, fontWeight: 900, color: "#C2410C" }}>
          ₹{finalPrice.toLocaleString("en-IN")}
        </span>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 1 — Runners per category: choose how many people are registered in each category
// ─────────────────────────────────────────────────────────────────────────────

function StepCounts({
  config, loading, counts, locked, onChange, onContinue,
}: {
  config: ItRunEventConfig | null;
  loading: boolean;
  counts: Record<string, number>;
  /** True once the registration exists: the runners are then fixed */
  locked: boolean;
  onChange: (categoryId: string, count: number) => void;
  onContinue: () => void;
}) {
  const eventDate = config?.event.event_date
    ? new Date(config.event.event_date + "T12:00:00Z").toLocaleDateString("en-IN", {
        day: "numeric", month: "long", year: "numeric",
      })
    : "—";

  if (loading) {
    return (
      <div style={{ textAlign: "center" as const, padding: "80px 0", color: "#64748B" }}>
        <div style={{
          width: 40, height: 40, margin: "0 auto 16px",
          border: `2px solid rgba(232,98,10,0.3)`, borderTopColor: ACCENT,
          borderRadius: "50%", animation: "spin 0.8s linear infinite",
        }} />
        Loading race categories…
      </div>
    );
  }

  const categories = config?.categories ?? [];
  const lines = bookingLines(counts, categories);
  const totals = bookingTotals(lines);
  const runners = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const stepButton = {
    width: 44, height: 44, borderRadius: 10, flexShrink: 0,
    border: "1px solid rgba(232,98,10,0.4)", background: "transparent",
    color: "#C2410C", fontSize: 22, fontWeight: 700, cursor: "pointer", fontFamily: "inherit",
  };

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <div style={{
          display: "inline-flex", alignItems: "center", gap: 6,
          background: "rgba(232,98,10,0.1)", border: "1px solid rgba(232,98,10,0.25)",
          borderRadius: 100, padding: "4px 12px", marginBottom: 14,
        }}>
          <span style={{
            fontSize: 9, color: "#C2410C", fontWeight: 700,
            letterSpacing: "0.14em", textTransform: "uppercase" as const,
          }}>
            {config?.event.subtitle ?? "IT Professionals Only"}
          </span>
        </div>
        <h1 style={{
          fontSize: "clamp(22px,4vw,30px)", fontWeight: 900, color: "#0F172A",
          margin: "0 0 6px", lineHeight: 1.2,
        }}>
          How many runners?
        </h1>
        <p style={{ fontSize: 13, color: "#64748B", margin: "0 0 12px" }}>
          {config?.event.venue_name && `${config.event.venue_name} · `}{eventDate}
        </p>
        <p style={{ fontSize: 13, color: "#64748B", margin: 0, lineHeight: 1.6 }}>
          Choose how many people you are registering in each category. Each person gets their own QR, BIB and race-day details.
          Duo and Parent &amp; Child categories are sold in pairs, and each pair pays once.
        </p>
      </div>

      {locked && (
        <div role="note" style={{
          fontSize: 13, color: "#B45309", background: "rgba(217,119,6,0.06)",
          border: "1px solid rgba(217,119,6,0.2)", borderRadius: 10, padding: "10px 14px", marginBottom: 16, lineHeight: 1.5,
        }}>
          Your runners are fixed once registration has started. To change them, email info@connectedsteps.in.
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column" as const, gap: 10 }}>
        {categories.map(cat => {
          const count = counts[cat.id] ?? 0;
          const team = teamSize(cat);
          const max = maxCountFor(cat);
          const left = seatsLeft(cat);
          const disabled = locked || cat.is_soldout;
          const price = cat.early_bird ? cat.early_bird.finalPrice : cat.price_rupees;
          return (
            <div key={cat.id} style={{
              ...CARD_BASE,
              padding: 16,
              border: `1px solid ${cat.color}22`,
              opacity: cat.is_soldout ? 0.45 : 1,
              display: "flex", flexWrap: "wrap" as const, alignItems: "center", gap: 14,
            }}>
              <div style={{ flex: "1 1 180px", minWidth: 0 }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#0F172A" }}>
                  {cat.name}
                  {cat.is_soldout && (
                    <span style={{
                      marginLeft: 8, fontSize: 10, color: "#DC2626",
                      background: "rgba(220,38,38,0.1)", padding: "1px 6px", borderRadius: 4,
                    }}>
                      SOLD OUT
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: "#64748B", marginTop: 3, lineHeight: 1.5 }}>
                  {cat.distance_km} KM · {cat.is_timed ? "Timed" : "Non-Timed"}
                  {cat.category_type !== "solo" && ` · Pairs: ${cat.participant_labels.map(l => l.label).join(" + ")}`}
                </div>
                <ItRunPerkIcons perks={perksFor(cat.inclusions)} color={cat.color} />
                {left !== null && !cat.is_soldout && left <= 20 && (
                  <div style={{ fontSize: 11, color: "#B45309", marginTop: 4 }}>Only {left} spots left</div>
                )}
              </div>

              <div style={{ textAlign: "right" as const, flexShrink: 0 }}>
                {/* With an early bird: the normal price is struck through, the early-bird price is the one to notice,
                    and the saving is shown. The server decides the offer and its price; the window has already been checked there. */}
                {cat.early_bird && (
                  <div style={{ fontSize: 13, color: "#64748B", textDecoration: "line-through" }}>
                    ₹{cat.price_rupees.toLocaleString("en-IN")}
                  </div>
                )}
                <div style={{ fontSize: 18, fontWeight: 900, color: cat.color }}>
                  ₹{price.toLocaleString("en-IN")}
                </div>
                {cat.early_bird && (
                  <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 6, flexWrap: "wrap" as const, marginTop: 4 }}>
                    <span style={{ fontSize: 10, fontWeight: 800, color: "#FFFFFF", background: "#059669", padding: "2px 6px", borderRadius: 4, letterSpacing: "0.06em" }}>
                      EARLY BIRD
                    </span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#059669" }}>
                      Save ₹{Math.max(0, cat.price_rupees - price).toLocaleString("en-IN")}
                    </span>
                  </div>
                )}
                <div style={{ fontSize: 11, color: "#64748B", marginTop: 2 }}>
                  {cat.category_type === "solo" ? "per runner" : "per pair"}
                </div>
                {cat.early_bird?.endsAt && (
                  <div style={{ fontSize: 11, color: "#B45309", marginTop: 4, lineHeight: 1.4 }}>
                    Offer ends {formatIst(cat.early_bird.endsAt)}
                  </div>
                )}
              </div>

              {/* Pair categories count pairs (the price is per pair). The state still holds runners: one pair = team runners. */}
              <div role="group" aria-label={`${team > 1 ? "Pairs" : "Runners"} in ${cat.name}`} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <button
                  type="button"
                  aria-label={team > 1 ? `Remove one pair from ${cat.name}` : `Remove ${team} from ${cat.name}`}
                  disabled={disabled || count <= 0}
                  onClick={() => onChange(cat.id, Math.max(0, count - team))}
                  style={{ ...stepButton, opacity: disabled || count <= 0 ? 0.35 : 1 }}
                >
                  −
                </button>
                <span aria-live="polite" style={{ minWidth: 28, textAlign: "center" as const, fontSize: 18, fontWeight: 800, color: "#0F172A" }}>
                  {team > 1 ? Math.round(count / team) : count}
                </span>
                <button
                  type="button"
                  aria-label={team > 1 ? `Add one pair to ${cat.name}` : `Add ${team} to ${cat.name}`}
                  disabled={disabled || count + team > max}
                  onClick={() => onChange(cat.id, count + team)}
                  style={{ ...stepButton, opacity: disabled || count + team > max ? 0.35 : 1 }}
                >
                  +
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ ...CARD_BASE, padding: 16, marginTop: 20, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" as const }}>
        <div style={{ fontSize: 13, color: "#64748B" }}>
          {runners} {runners === 1 ? "runner" : "runners"}
          {lines.length > 0 && ` in ${lines.length} ${lines.length === 1 ? "category" : "categories"}`}
        </div>
        <div style={{ fontSize: 20, fontWeight: 900, color: "#C2410C" }}>
          ₹{totals.total.toLocaleString("en-IN")}
        </div>
      </div>
      <p style={{ fontSize: 11, color: "#64748B", margin: "8px 0 0", lineHeight: 1.5 }}>
        Shown before any coupon. The amount is confirmed by the server when you register.
      </p>

      <button
        type="button"
        onClick={onContinue}
        disabled={runners === 0}
        style={{ ...BTN_PRIMARY, width: "100%", justifyContent: "center", marginTop: 18, opacity: runners === 0 ? 0.5 : 1 }}
      >
        Continue to participant details →
      </button>

      {config && (
        <div style={{ marginTop: 24, fontSize: 12, color: "#64748B", lineHeight: 1.7 }}>
          By registering you agree to the event terms. Questions? Email{" "}
          <a href={`mailto:${config.registration.contact_email}`}
            style={{ color: "#C2410C", textDecoration: "none" }}>
            {config.registration.contact_email}
          </a>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 2 — Participant Details (one participant at a time). Each participant's category comes from their slot.
// ─────────────────────────────────────────────────────────────────────────────

function StepParticipants({
  slots, participantSubIdx, setParticipantSubIdx,
  participants, errors, onChange, submitError,
  onBack, onNext, returnToReview, validateNameField,
}: {
  slots: ParticipantSlot[];
  participantSubIdx: number;
  setParticipantSubIdx: (idx: number) => void;
  participants: Participant[];
  errors: ParticipantErrors[];
  onChange: (idx: number, field: keyof Participant, val: string | File | null) => void;
  submitError: string;
  onBack: () => void;
  validateNameField: (idx: number, field: "firstName" | "lastName" | "bibName" | "emergencyName") => void;
  onNext: () => void;
  returnToReview?: boolean;
}) {
  const slot = slots[participantSubIdx];
  const category = slot?.category ?? null;
  const total = participants.length;
  const isLast = participantSubIdx === total - 1;
  const nextSlot = slots[participantSubIdx + 1];

  return (
    <div>
      <ProgressStepper step={2} participantSubIdx={participantSubIdx} participantCount={total} />

      {/* Category of the runner being entered */}
      {category && (
        <div style={{
          display: "flex", alignItems: "center", gap: 10,
          marginBottom: 24,
          padding: "10px 14px",
          background: `${category.color}09`,
          border: `1px solid ${category.color}22`,
          borderRadius: 10,
        }}>
          <div style={{ width: 6, height: 6, borderRadius: "50%", background: category.color, flexShrink: 0 }} />
          <span style={{ fontSize: 12, color: "#64748B", flex: 1, minWidth: 0 }}>
            {category.name}
            <span style={{ color: "#64748B", marginLeft: 6 }}>
              {category.distance_km} KM
              {category.is_timed ? " · Timed" : " · Non-Timed"}
            </span>
          </span>
          <span style={{ fontSize: 13, fontWeight: 700, color: category.color }}>
            ₹{category.price_rupees.toLocaleString("en-IN")}
          </span>
        </div>
      )}

      {/* ── Participant navigation tabs: each shows the runner's label and their category ── */}
      {total > 1 && (
        <div style={{ marginBottom: 24 }}>
          <div style={{
            display: "flex", alignItems: "stretch", gap: 8, flexWrap: "wrap" as const,
            paddingBottom: 12, borderBottom: "1px solid #F8FAFC",
          }}>
            {participants.map((_, idx) => {
              const active = idx === participantSubIdx;
              const tabCategory = slots[idx]?.category;
              return (
                <button
                  key={idx}
                  onClick={() => setParticipantSubIdx(idx)}
                  style={{
                    padding: "6px 12px", borderRadius: 8, fontSize: 12, fontWeight: 600,
                    cursor: "pointer", border: "1px solid #CBD5E1",
                    background: active ? ACCENT : "transparent",
                    color: active ? "#000" : "#64748B",
                    transition: "all 0.15s", textAlign: "left" as const, fontFamily: "inherit",
                  }}
                >
                  <span style={{ display: "block" }}>{slots[idx]?.label ?? `Participant ${idx + 1}`}</span>
                  {tabCategory && (
                    <span style={{ display: "block", fontSize: 10, fontWeight: 500, opacity: active ? 0.8 : 0.6 }}>
                      {tabCategory.name}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <ParticipantForm
        key={participantSubIdx}
        participantLabel={slot?.label ?? `Participant ${participantSubIdx + 1}`}
        roleLabel={
          total === 1 ? "Your personal details — printed on BIB and certificate" :
          slot?.isChild ? "Child participant (age ≤ 15) — child sizes shown" :
          category?.category_type === "kid" ? "Parent / Guardian — confirmation email goes here" :
          participantSubIdx === 0 ? "Lead registrant — confirmation email goes here" :
          "Second participant — BIB and certificate details"
        }
        data={participants[participantSubIdx]}
        onChange={(field, val) => onChange(participantSubIdx, field, val)}
        onNameBlur={field => validateNameField(participantSubIdx, field)}
        errors={errors[participantSubIdx] ?? {}}
        isChild={slot?.isChild ?? false}
        tshirtSizes={slot?.tshirtSizes.length ? slot.tshirtSizes : TSHIRT_SIZES}
        indexOfTotal={`${participantSubIdx + 1} of ${total}`}
      />

      {submitError && (
        <div style={{
          color: "#DC2626", fontSize: 13, marginTop: 16, marginBottom: 4,
          padding: "10px 14px", background: "rgba(220,38,38,0.06)",
          border: "1px solid rgba(220,38,38,0.2)", borderRadius: 8,
        }}>
          {submitError}
        </div>
      )}

      <div style={{ display: "flex", gap: 10, marginTop: 24, flexWrap: "wrap" as const }}>
        <button onClick={onBack} style={BTN_GHOST}>← Back</button>
        <button onClick={onNext} style={{ ...BTN_PRIMARY, flex: 1, justifyContent: "center" }}>
          {returnToReview
            ? "Save & Return to Review →"
            : isLast
              ? "Continue to Verification →"
              : `Next: ${nextSlot?.label ?? "Participant " + (participantSubIdx + 2)} →`}
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 3 — Company Verification (optional upload)
// ─────────────────────────────────────────────────────────────────────────────

function StepCompany({
  slots, participants, uploading, onChange, onUpload, onBack, onNext, returnToReview, idError,
}: {
  slots: ParticipantSlot[];
  participants: Participant[];
  uploading: number[];
  onChange: (idx: number, field: keyof Participant, val: string | File | null) => void;
  onUpload: (idx: number, file: File) => void;
  idError?: string;
  onBack: () => void;
  onNext: () => void;
  returnToReview?: boolean;
}) {
  const nonChildIdxs = participants
    .map((_, idx) => idx)
    .filter(idx => !(slots[idx]?.isChild ?? false));

  return (
    <div>
      <ProgressStepper step={3} />
      <h2 style={{ fontSize: "clamp(20px,3vw,24px)", fontWeight: 800, color: "#0F172A", marginBottom: 6 }}>
        Company Verification
      </h2>
      <p style={{ fontSize: 13, color: "#64748B", marginBottom: 20 }}>
        Upload a company ID or a government-issued photo ID for each adult. This is required to complete your registration.
      </p>

      <div style={{
        ...CARD_BASE, padding: 14, marginBottom: 20,
        border: "1px solid rgba(232,98,10,0.15)", background: "rgba(232,98,10,0.03)",
      }}>
        <div style={{ fontSize: 12, color: "#C2410C", fontWeight: 600, marginBottom: 2 }}>Accepted documents</div>
        <div style={{ fontSize: 12, color: "#64748B", lineHeight: 1.6 }}>
          Company ID card, Employee card, or Offer Letter showing company name.
          A photo of yourself holding the ID is also acceptable.
        </div>
      </div>

      {nonChildIdxs.map(idx => {
        const p       = participants[idx];
        const label   = slots[idx]?.label ?? `Participant ${idx + 1}`;
        const uploaded = p.companyIdUrl && p.companyIdUrl !== "error";
        const errored  = p.companyIdUrl === "error";

        return (
          <div key={idx} style={{ ...CARD_BASE, padding: 20, marginBottom: 14 }}>
            <div style={{ fontSize: 11, color: "#C2410C", fontWeight: 700, letterSpacing: "0.06em", marginBottom: 14, textTransform: "uppercase" as const }}>
              {label} — {p.companyName || "Company not specified"}
            </div>

            {/* An ID is required: a company or government-issued photo ID, verified by an admin before confirmation. */}
            {(() => {
              const choice = "upload" as const;
              return (
                <>
                  {choice === "upload" && (
                    <div role="radiogroup" aria-label={`Type of ID for ${label}`}
                      style={{ display: "flex", gap: 8, flexWrap: "wrap" as const, marginBottom: 12 }}>
                      {([
                        { value: "company" as const,    text: "Company ID" },
                        { value: "government" as const, text: "Government-issued photo ID" },
                      ]).map(opt => {
                        const active = (p.idDocType ?? "company") === opt.value;
                        return (
                          <button key={opt.value} type="button" role="radio" aria-checked={active}
                            onClick={() => onChange(idx, "idDocType", opt.value)}
                            style={{
                              padding: "8px 12px", borderRadius: 8, cursor: "pointer", fontFamily: "inherit", fontSize: 12, fontWeight: 600,
                              color: "#0F172A", background: active ? `${ACCENT}14` : "#F8FAFC",
                              border: `1px solid ${active ? ACCENT : "#CBD5E1"}`,
                            }}>
                            {active ? "✓ " : ""}{opt.text}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {choice === "upload" && (uploaded ? (
                    <div style={{
                      display: "flex", alignItems: "center", gap: 12, padding: "12px 16px",
                      background: "rgba(5,150,105,0.06)", border: "1px solid rgba(5,150,105,0.18)",
                      borderRadius: 10,
                    }}>
                      <span style={{ color: "#059669", fontSize: 18, flexShrink: 0 }}>✓</span>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 13, color: "#059669", fontWeight: 600 }}>ID uploaded. Admin review is pending.</div>
                        <button onClick={() => onChange(idx, "companyIdUrl", "")}
                          style={{
                            background: "none", border: "none", color: "#64748B", fontSize: 11,
                            cursor: "pointer", padding: 0, marginTop: 2, fontFamily: "inherit",
                          }}>
                          Upload a different file
                        </button>
                      </div>
                    </div>
                  ) : (
                    <label style={{
                      display: "flex", flexDirection: "column" as const, alignItems: "center",
                      padding: "28px 20px",
                      border: `2px dashed ${errored ? "rgba(220,38,38,0.4)" : "#CBD5E1"}`,
                      borderRadius: 12, cursor: uploading.includes(idx) ? "wait" : "pointer", gap: 6,
                      textAlign: "center" as const,
                      background: "#F8FAFC", transition: "border-color 0.2s",
                    }}>
                      {uploading.includes(idx) ? (
                        <div style={{ fontSize: 13, color: "#64748B" }} role="status">Uploading… please keep this page open.</div>
                      ) : (
                        <>
                          <div style={{ fontSize: 24, color: "#64748B" }}>↑</div>
                          <div style={{ fontSize: 14, color: "#64748B", fontWeight: 600 }}>Choose your company ID file</div>
                          <div style={{ fontSize: 11, color: "#64748B" }}>JPG, PNG, WEBP or PDF · max 5 MB</div>
                          {errored && (
                            <div role="alert" style={{ fontSize: 12, color: "#DC2626", marginTop: 4 }}>Upload failed. Please try again.</div>
                          )}
                        </>
                      )}
                      <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" style={{ display: "none" }}
                        disabled={uploading.includes(idx)}
                        onChange={ev => {
                          const file = ev.target.files?.[0];
                          if (file && !uploading.includes(idx)) { onChange(idx, "companyIdFile", file); onUpload(idx, file); }
                          ev.target.value = "";
                        }} />
                    </label>
                  ))}
                </>
              );
            })()}
          </div>
        );
      })}

      <div style={{
        ...CARD_BASE, padding: 14, marginBottom: 24,
        fontSize: 12, color: "#64748B", lineHeight: 1.7,
      }}>
        Your ID is checked by an admin. Your registration is confirmed once the ID is verified.
      </div>

      {idError && (
        <div role="alert" style={{ fontSize: 13, color: "#DC2626", marginBottom: 12, lineHeight: 1.5 }}>{idError}</div>
      )}

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" as const }}>
        <button onClick={onBack} style={BTN_GHOST}>← Back</button>
        <button onClick={onNext} style={{ ...BTN_PRIMARY, flex: 1, justifyContent: "center" }}>
          {returnToReview ? "Save & Return to Review →" : "Review Registration →"}
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 4 — Review
// ─────────────────────────────────────────────────────────────────────────────

function ReviewSectionHeader({
  label, onEdit, editLabel = "Edit",
}: { label: string; onEdit: () => void; editLabel?: string }) {
  return (
    <div style={{
      display: "flex", alignItems: "center", justifyContent: "space-between",
      marginBottom: 14,
    }}>
      <div style={{
        fontSize: 10, color: "#C2410C", fontWeight: 700,
        textTransform: "uppercase" as const, letterSpacing: "0.1em",
      }}>
        {label}
      </div>
      <button
        onClick={onEdit}
        style={BTN_EDIT}
        onMouseEnter={e => {
          (e.currentTarget as HTMLButtonElement).style.borderColor = "#94A3B8";
          (e.currentTarget as HTMLButtonElement).style.color = "#64748B";
        }}
        onMouseLeave={e => {
          (e.currentTarget as HTMLButtonElement).style.borderColor = "#CBD5E1";
          (e.currentTarget as HTMLButtonElement).style.color = "#64748B";
        }}
      >
        {editLabel}
      </button>
    </div>
  );
}

function StepReview({
  slots, lines, participants, coupon, basePrice, discount, finalPrice,
  onBack, onNext,
  onEditParticipant, onEditVerification, onEditCategory, onEditCoupon,
}: {
  slots: ParticipantSlot[];
  lines: BookingLine[];
  participants: Participant[];
  coupon: CouponData | null;
  basePrice: number;
  discount: number;
  finalPrice: number;
  onBack: () => void;
  onNext: () => void;
  onEditParticipant: (idx: number) => void;
  onEditVerification: () => void;
  onEditCategory: () => void;
  onEditCoupon: () => void;
}) {
  const nonChildIdxs = participants
    .map((_, i) => i)
    .filter(i => !(slots[i]?.isChild ?? false));

  return (
    <div>
      <ProgressStepper step={4} />
      <h2 style={{ fontSize: "clamp(20px,3vw,24px)", fontWeight: 800, color: "#0F172A", marginBottom: 6 }}>
        Review Your Registration
      </h2>
      <p style={{ fontSize: 13, color: "#64748B", marginBottom: 20 }}>
        Everything look right? You can edit any section below before paying.
      </p>

      {/* ── Categories ── */}
      <div style={{ ...CARD_BASE, padding: 18, marginBottom: 10 }}>
        <ReviewSectionHeader label="Categories" onEdit={onEditCategory} editLabel="Change" />
        <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
          {lines.map(line => (
            <div key={line.category.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#0F172A" }}>
                  {line.category.name}
                  {line.count > 1 && <span style={{ fontSize: 12, color: "#64748B", fontWeight: 500 }}>{` × ${line.count} runners`}</span>}
                </div>
                <div style={{ fontSize: 12, color: "#64748B", marginTop: 3, display: "flex", gap: 8, flexWrap: "wrap" as const }}>
                  <span>{`${line.category.distance_km} KM`}</span>
                  <span style={{ color: "#64748B" }}>·</span>
                  <span>{line.category.is_timed ? "Timed" : "Non-Timed"}</span>
                  {line.category.category_type !== "solo" && (
                    <>
                      <span style={{ color: "#64748B" }}>·</span>
                      <span>{`${line.count / teamSize(line.category)} ${line.count / teamSize(line.category) === 1 ? "pair" : "pairs"}`}</span>
                    </>
                  )}
                </div>
              </div>
              <div style={{ textAlign: "right" as const, flexShrink: 0 }}>
                <div style={{ fontSize: 18, fontWeight: 900, color: line.category.color }}>
                  ₹{line.total.toLocaleString("en-IN")}
                </div>
                {line.discount > 0 && (
                  <div style={{ fontSize: 10, color: "#059669" }}>early bird applied</div>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* ── Per-participant cards ── */}
      {participants.map((p, idx) => {
        const pl    = slots[idx];
        const label = pl?.label ?? `Participant ${idx + 1}`;
        const fields: string[][] = [
          ["Name",    `${p.firstName} ${p.lastName}`],
          ["Gender",  p.gender === "prefer_not" ? "Prefer not to say" : p.gender],
          ["DOB",     p.dob],
          ["Mobile",  p.mobile],
          ["Blood",   p.bloodGroup],
          ["T-Shirt", p.tshirtSize],
          ...(pl?.isChild ? [] : [
            ["Email",      p.email],
            ["Company",    p.companyName],
            ["Emergency",  p.emergencyName ? `${p.emergencyName} · ${p.emergencyPhone}` : ""],
          ]),
        ];

        return (
          <div key={idx} style={{ ...CARD_BASE, padding: 18, marginBottom: 10 }}>
            <ReviewSectionHeader
              label={label + (pl?.isChild ? " (Child)" : "") + (pl?.category ? ` · ${pl.category.name}` : "")}
              onEdit={() => onEditParticipant(idx)}
            />
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(130px,1fr))", gap: "10px 16px" }}>
              {fields.filter(([, v]) => v?.trim()).map(([lbl, val]) => (
                <div key={lbl} style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 9, color: "#64748B", textTransform: "uppercase" as const, letterSpacing: "0.08em", marginBottom: 2 }}>
                    {lbl}
                  </div>
                  <div style={{ fontSize: 12, color: "#64748B", overflowWrap: "anywhere" as const }}>{val}</div>
                </div>
              ))}
            </div>
          </div>
        );
      })}

      {/* ── Company Verification ── */}
      {nonChildIdxs.length > 0 && (
        <div style={{ ...CARD_BASE, padding: 18, marginBottom: 10 }}>
          <ReviewSectionHeader label="Company Verification" onEdit={onEditVerification} />
          <div style={{ display: "flex", flexDirection: "column" as const, gap: 10 }}>
            {nonChildIdxs.map(idx => {
              const p     = participants[idx];
              const label = slots[idx]?.label ?? `Participant ${idx + 1}`;
              const ok    = p.companyIdUrl && p.companyIdUrl !== "error";
              return (
                <div key={idx} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{
                    width: 6, height: 6, borderRadius: "50%", flexShrink: 0,
                    background: ok ? "#059669" : "#64748B",
                  }} />
                  <div style={{ flex: 1 }}>
                    <span style={{ fontSize: 12, color: "#64748B" }}>{label}</span>
                    <span style={{ fontSize: 11, color: "#64748B", marginLeft: 8 }}>
                      {p.companyName || "No company"}
                    </span>
                  </div>
                  <span style={{
                    fontSize: 10, fontWeight: 600,
                    color:      ok ? "#059669" : "#64748B",
                    background: ok ? "rgba(5,150,105,0.07)" : "#FFFFFF",
                    padding: "2px 8px", borderRadius: 5,
                  }}>
                    {ok ? "ID Uploaded" : "Bring on day"}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Order Summary ── */}
      <div style={{ ...CARD_BASE, padding: 18, marginBottom: 24 }}>
        <ReviewSectionHeader label="Order Summary" onEdit={onEditCoupon} editLabel={coupon ? "Edit Coupon" : "Add Coupon"} />

        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: "#64748B", marginBottom: 8 }}>
          <span>{bookingSummary(lines)}</span>
          <span>₹{basePrice.toLocaleString("en-IN")}</span>
        </div>

        {coupon && (
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: "#059669", marginBottom: 8 }}>
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{
                fontSize: 9, fontWeight: 700, letterSpacing: "0.06em", padding: "1px 6px",
                background: "rgba(5,150,105,0.1)", borderRadius: 4, color: "#059669",
              }}>
                {coupon.code}
              </span>
              {coupon.label}
            </span>
            <span>−₹{discount.toLocaleString("en-IN")}</span>
          </div>
        )}

        <div style={{ height: 1, background: "#F8FAFC", margin: "10px 0 12px" }} />

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 13, color: "#64748B" }}>
            Total{coupon ? " (after discount)" : ""}
          </span>
          <span style={{ fontSize: 22, fontWeight: 900, color: "#C2410C" }}>
            ₹{finalPrice.toLocaleString("en-IN")}
          </span>
        </div>
      </div>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" as const }}>
        <button onClick={onBack} style={BTN_GHOST}>← Back</button>
        <button onClick={onNext} style={{ ...BTN_PRIMARY, flex: 1, justifyContent: "center" }}>
          Confirm & Proceed →
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 5 — Coupon + Order Summary
// ─────────────────────────────────────────────────────────────────────────────

function StepCoupon({
  categoryName, couponEnabled, couponCode, coupon, couponError, couponLoading,
  basePrice, discount, finalPrice,
  submitting, submitError,
  onCodeChange, onValidate, onClearCoupon,
  onBack, onSubmit, returnToReview, onSaveAndReturn,
}: {
  categoryName: string;
  couponEnabled: boolean;
  couponCode: string;
  coupon: CouponData | null;
  couponError: string;
  couponLoading: boolean;
  basePrice: number;
  discount: number;
  finalPrice: number;
  submitting: boolean;
  submitError: string;
  onCodeChange: (v: string) => void;
  onValidate: () => void;
  onClearCoupon: () => void;
  onBack: () => void;
  onSubmit: () => void;
  returnToReview?: boolean;
  onSaveAndReturn?: () => void;
}) {
  return (
    <div>
      <ProgressStepper step={5} />
      <h2 style={{ fontSize: "clamp(20px,3vw,24px)", fontWeight: 800, color: "#0F172A", marginBottom: 6 }}>
        {couponEnabled ? "Have a Coupon Code?" : "Order Summary"}
      </h2>
      <p style={{ fontSize: 13, color: "#64748B", marginBottom: 20 }}>
        {couponEnabled
          ? "Apply a discount code, or skip and proceed to payment."
          : "Review your order total before payment."}
      </p>

      {couponEnabled && (
        <div style={{ ...CARD_BASE, padding: 20, marginBottom: 18 }}>
          {!coupon ? (
            <>
              <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
                <input
                  style={{ ...INPUT_S, flex: 1, textTransform: "uppercase" as const, letterSpacing: "0.1em" }}
                  placeholder="COUPON CODE"
                  value={couponCode}
                  onChange={e => onCodeChange(e.target.value.toUpperCase())}
                  onKeyDown={e => e.key === "Enter" && onValidate()}
                />
                <button
                  onClick={onValidate}
                  disabled={couponLoading || !couponCode.trim()}
                  style={{
                    ...BTN_PRIMARY, flexShrink: 0, padding: "13px 20px",
                    opacity: (couponLoading || !couponCode.trim()) ? 0.45 : 1,
                  }}>
                  {couponLoading ? "…" : "Apply"}
                </button>
              </div>
              {couponError && (
                <div style={{ fontSize: 12, color: "#DC2626" }}>{couponError}</div>
              )}
            </>
          ) : (
            <div style={{
              display: "flex", alignItems: "center", gap: 12, padding: "12px 16px",
              background: "rgba(5,150,105,0.06)", border: "1px solid rgba(5,150,105,0.18)",
              borderRadius: 10,
            }}>
              <div style={{ fontSize: 16, fontWeight: 800, color: "#059669" }}>
                −₹{coupon.discount.toLocaleString("en-IN")}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, color: "#059669", fontWeight: 600 }}>{coupon.label}</div>
                <div style={{ fontSize: 11, color: "#64748B" }}>Code: {coupon.code}</div>
              </div>
              <button onClick={onClearCoupon}
                style={{
                  background: "none", border: "none", color: "#64748B", cursor: "pointer",
                  fontSize: 18, fontFamily: "inherit", padding: "2px 6px", lineHeight: 1,
                }}>
                ×
              </button>
            </div>
          )}
        </div>
      )}

      {/* Order summary */}
      <div style={{ ...CARD_BASE, padding: 20, marginBottom: 24 }}>
        <div style={{ fontSize: 10, color: "#C2410C", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.1em", marginBottom: 14 }}>
          Order Summary
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, color: "#64748B", marginBottom: 8 }}>
          <span>{categoryName}</span>
          <span>₹{basePrice.toLocaleString("en-IN")}</span>
        </div>
        {coupon && (
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, color: "#059669", marginBottom: 8 }}>
            <span>Coupon ({coupon.code})</span>
            <span>−₹{discount.toLocaleString("en-IN")}</span>
          </div>
        )}
        <div style={{ height: 1, background: "#E2E8F0", margin: "12px 0" }} />
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 14, color: "#64748B" }}>Total</span>
          <span style={{ fontSize: 24, fontWeight: 900, color: "#C2410C" }}>
            ₹{finalPrice.toLocaleString("en-IN")}
          </span>
        </div>
      </div>

      {submitError && (
        <div style={{
          color: "#DC2626", fontSize: 13, marginBottom: 16,
          padding: "10px 14px", background: "rgba(220,38,38,0.06)",
          border: "1px solid rgba(220,38,38,0.2)", borderRadius: 8,
        }}>
          {submitError}
        </div>
      )}

      {returnToReview ? (
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" as const }}>
          <button onClick={onSaveAndReturn} style={{ ...BTN_PRIMARY, flex: 1, justifyContent: "center" }}>
            Save & Return to Review →
          </button>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" as const }}>
          <button onClick={onBack} style={BTN_GHOST}>← Back</button>
          <button onClick={onSubmit} disabled={submitting}
            style={{ ...BTN_PRIMARY, flex: 1, justifyContent: "center", opacity: submitting ? 0.6 : 1 }}>
            {submitting
              ? "Processing…"
              : finalPrice === 0
                ? "Complete Registration (Free)"
                : `Proceed to Payment · ₹${finalPrice.toLocaleString("en-IN")}`}
          </button>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 6 — Payment
// ─────────────────────────────────────────────────────────────────────────────

function StepPayment({
  regCode, finalPrice, submitting, submitError, onPay, onBackToEdit, onAddCategory, checkoutCount,
}: {
  regCode: string; finalPrice: number;
  submitting: boolean; submitError: string; onPay: () => void;
  /** Stage 3: offered only to allowlisted accounts. Keeps this registration and starts another category. */
  onAddCategory?: () => void;
  /** How many registrations this one payment covers */
  checkoutCount: number;
  /** Returns to the review step. The same registration and payment order are kept. */
  onBackToEdit: () => void;
}) {
  return (
    <div>
      <ProgressStepper step={6} />
      <h2 style={{ fontSize: "clamp(20px,3vw,24px)", fontWeight: 800, color: "#0F172A", marginBottom: 6 }}>
        Complete Payment
      </h2>
      <p style={{ fontSize: 13, color: "#64748B", marginBottom: 20 }}>
        Your registration is saved. Complete payment now to confirm your spot.
      </p>

      <div style={{ ...CARD_BASE, padding: 24, marginBottom: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" as const, gap: 16 }}>
          <div>
            <div style={{ fontSize: 10, color: "#64748B", textTransform: "uppercase" as const, letterSpacing: "0.1em", marginBottom: 6 }}>
              Registration Saved
            </div>
            <div style={{ fontSize: 22, fontWeight: 900, color: "#0F172A", letterSpacing: "0.06em" }}>{regCode}</div>
            <div style={{ fontSize: 11, color: "#64748B", marginTop: 3 }}>Your registration code</div>
          </div>
          <div style={{ textAlign: "right" as const }}>
            <div style={{ fontSize: 11, color: "#64748B", marginBottom: 2 }}>Amount Due</div>
            <div style={{ fontSize: 32, fontWeight: 900, color: "#C2410C" }}>₹{finalPrice.toLocaleString("en-IN")}</div>
          </div>
        </div>
      </div>

      <div style={{ ...CARD_BASE, padding: 14, marginBottom: 24, fontSize: 12, color: "#64748B", lineHeight: 1.7 }}>
        Your spot is reserved for <strong style={{ color: "#64748B" }}>15 minutes</strong>. Complete payment now to avoid losing it.
        We accept UPI, Cards, Net Banking, and Wallets.
      </div>

      {checkoutCount > 1 && (
        <div style={{ fontSize: 12, color: "#64748B", marginBottom: 12 }}>
          {checkoutCount} registrations are paid together in this payment.
        </div>
      )}

      <div style={{ display: "flex", justifyContent: "flex-start", gap: 10, flexWrap: "wrap" as const, marginBottom: 12 }}>
        <button onClick={onBackToEdit} disabled={submitting} style={{ ...BTN_GHOST, opacity: submitting ? 0.5 : 1 }}>
          &larr; Back to Edit Details
        </button>
        {onAddCategory && (
          <button onClick={onAddCategory} disabled={submitting} style={{ ...BTN_GHOST, opacity: submitting ? 0.5 : 1 }}>
            + Add another category
          </button>
        )}
      </div>

      <button
        onClick={onPay}
        disabled={submitting}
        style={{ ...BTN_PRIMARY, width: "100%", justifyContent: "center", fontSize: 16, padding: "18px 28px", opacity: submitting ? 0.6 : 1 }}>
        {submitting ? "Opening Payment…" : `Pay ₹${finalPrice.toLocaleString("en-IN")} Now`}
      </button>

      {submitError && (
        <div style={{
          color: "#DC2626", fontSize: 13, marginTop: 12,
          padding: "10px 14px", background: "rgba(220,38,38,0.06)",
          border: "1px solid rgba(220,38,38,0.2)", borderRadius: 8,
        }}>
          {submitError}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 7 — Success
// ─────────────────────────────────────────────────────────────────────────────

function StepSuccess({ regCode, paymentDone, eventTitle }: {
  regCode: string; paymentDone: boolean; eventTitle: string;
}) {
  return (
    <div style={{ textAlign: "center" as const, paddingTop: 32 }}>
      <div style={{
        width: 72, height: 72, margin: "0 auto 20px",
        background: "rgba(5,150,105,0.07)", border: "2px solid rgba(5,150,105,0.2)",
        borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center",
        fontSize: 28, color: "#059669", animation: "popIn 0.5s ease",
      }}>
        ✓
      </div>

      <h1 style={{ fontSize: "clamp(22px,4vw,30px)", fontWeight: 900, color: "#0F172A", marginBottom: 8 }}>
        {paymentDone ? "Payment Confirmed!" : "Registration Complete!"}
      </h1>
      <p style={{ fontSize: 15, color: "#64748B", marginBottom: 4 }}>
        You are registered for <strong style={{ color: "#64748B" }}>{eventTitle}</strong>
      </p>
      <p style={{ fontSize: 13, color: "#64748B", marginBottom: 32 }}>
        Check your email for the confirmation, QR code, and invoice.
      </p>

      <div style={{ ...CARD_BASE, padding: 24, marginBottom: 20, maxWidth: 380, margin: "0 auto 20px" }}>
        <div style={{ fontSize: 10, color: "#64748B", textTransform: "uppercase" as const, letterSpacing: "0.1em", marginBottom: 6 }}>
          Registration Code
        </div>
        <div style={{ fontSize: 30, fontWeight: 900, color: "#C2410C", letterSpacing: "0.1em", marginBottom: 6 }}>
          {regCode}
        </div>
        <div style={{ fontSize: 11, color: "#64748B", lineHeight: 1.6 }}>
          Save this code. Use it to access your participant dashboard and book your BIB collection slot.
        </div>
      </div>

      <div style={{
        display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10,
        marginBottom: 24, maxWidth: 420, margin: "0 auto 24px",
      }}>
        {[
          { icon: "✉", label: "Confirmation Email", note: "Sent to your inbox" },
          { icon: "⬡", label: "QR Code",            note: "In your email" },
          { icon: "📋", label: "BIB Collection",    note: "Book slot on dashboard" },
        ].map(item => (
          <div key={item.label} style={{ ...CARD_BASE, padding: 14, textAlign: "center" as const }}>
            <div style={{ fontSize: 20, marginBottom: 5 }}>{item.icon}</div>
            <div style={{ fontSize: 11, color: "#64748B", fontWeight: 600, marginBottom: 2 }}>{item.label}</div>
            <div style={{ fontSize: 10, color: "#64748B" }}>{item.note}</div>
          </div>
        ))}
      </div>

      <div style={{ display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap" as const }}>
        <Link href={`/it-run/dashboard/${regCode}`} style={BTN_PRIMARY}>
          View My Dashboard
        </Link>
        <Link href="/it-run" style={BTN_GHOST}>Back to Event</Link>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// RegisterPageContent — orchestrator
// ─────────────────────────────────────────────────────────────────────────────

function RegisterPageContent() {
  const searchParams = useSearchParams();

  // Config
  const [config,        setConfig]        = useState<ItRunEventConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);

  // Flow — step 1=Category, 2=Participants, 3=Verification, 4=Review, 5=Coupon, 6=Payment, 7=Success
  const [step,              setStep]             = useState(1);
  const [participantSubIdx, setParticipantSubIdx] = useState(0);
  const [selectedCat,       setSelectedCat]      = useState<ItRunCategory | null>(null);
  // Runners per category, chosen on step 1. The participant list follows from these counts.
  const [counts,            setCounts]           = useState<Record<string, number>>({});
  const [participants,      setParticipants]     = useState<Participant[]>([emptyParticipant()]);
  const [pErrors,           setPErrors]          = useState<ParticipantErrors[]>([{}]);
  // Set when a validation pass has just shown errors; the effect below brings the first one into view (mobile especially)
  const scrollToErrorRef = useRef(false);
  useEffect(() => {
    if (!scrollToErrorRef.current) return;
    scrollToErrorRef.current = false;
    const el = document.querySelector<HTMLElement>('[data-field-error="true"]');
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.querySelector<HTMLElement>("input, select")?.focus({ preventScroll: true });
  }, [pErrors]);

  // Coupon
  const [couponCode,    setCouponCode]    = useState("");
  const [coupon,        setCoupon]        = useState<CouponData | null>(null);
  const [couponError,   setCouponError]   = useState("");
  const [couponLoading, setCouponLoading] = useState(false);

  // Edit-from-review: when true, step 2/3/5 return to step 4 after saving
  const [returnToReview, setReturnToReview] = useState(false);

  // Submission
  const [submitting,  setSubmitting]  = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [regCode,     setRegCode]     = useState("");
  const [regId,       setRegId]       = useState("");
  // Stage 3: registrations already submitted in this checkout (a second category for someone else). Paid together
  // with the current one, in one Razorpay order. Empty for an ordinary single-category registration.
  const [sessionRegs, setSessionRegs] = useState<Array<{ id: string; code: string; finalPrice: number; categoryName: string }>>([]);
  const [dashboardUrl, setDashboardUrl] = useState("");
  // Server IDs of this registration's participants, in form order. Needed to edit an existing registration.
  const [participantIds, setParticipantIds] = useState<string[]>([]);
  // Coupon used when the registration (and its payment order) was created. A payment order cannot change its price.
  const [regCouponCode, setRegCouponCode] = useState<string | null>(null);
  // When payment step is restored from a draft after page refresh, we use the
  // price that was returned by the register API (already committed to the DB)
  // rather than re-deriving it, in case the coupon state didn't survive.
  const [finalPriceOverride, setFinalPriceOverride] = useState<number | null>(null);
  const [paymentDone, setPaymentDone] = useState(false);

  // Upload
  const [uploading, setUploading] = useState<number[]>([]);

  // Draft resume — holds a found draft until the user chooses Continue or Start New
  const [draftToResume, setDraftToResume] = useState<DraftRecord | null>(null);
  // "Start New Registration" asks for a second, explicit tap on the page (not a browser dialog, which some phone browsers suppress)
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // Server draft: "saved" only when the server confirms. The version stops a stale tab overwriting newer progress.
  const [serverDraft, setServerDraft] = useState<{ token: string; version: number; savedAt: number } | null>(null);
  const [serverSave, setServerSave] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [serverSaveError, setServerSaveError] = useState("");
  const [serverSavedAt, setServerSavedAt] = useState<number | null>(null);
  // The details as last confirmed by the server. Compared with the current details to show "Unsaved changes".
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const savingRef = useRef(false);
  const [categoryNotice, setCategoryNotice] = useState("");
  const [companyError, setCompanyError] = useState("");
  // Offline / save status indicator
  const [isOffline,  setIsOffline]  = useState(false);
  const [saveStatus, setSaveStatus] = useState<"saved" | "offline" | "">("");

  // ── Email verification gate ──────────────────────────────────────────────────
  const [sessionChecked,  setSessionChecked]  = useState(false);
  const [emailVerified,   setEmailVerified]   = useState(false);
  const [verifiedEmail,     setVerifiedEmail]     = useState("");
  const [verifiedFirstName, setVerifiedFirstName] = useState("");
  const [isReturningUser,   setIsReturningUser]   = useState(false);
  const [profileData,     setProfileData]     = useState<ProfileAutoFill | null>(null);
  const [profileApplied,  setProfileApplied]  = useState(false);
  // OTP sub-states
  const [gateEmail,    setGateEmail]    = useState("");
  const [otpSent,      setOtpSent]      = useState(false);
  const [otpInput,     setOtpInput]     = useState("");
  const [needsName,    setNeedsName]    = useState(false);
  const [nameFirst,    setNameFirst]    = useState("");
  const [nameLast,     setNameLast]     = useState("");
  const [nameMobile,   setNameMobile]   = useState("");
  const [otpError,     setOtpError]     = useState("");
  const [sendingOtp,   setSendingOtp]   = useState(false);
  const [verifyingOtp, setVerifyingOtp] = useState(false);
  const [resendAt,     setResendAt]     = useState(0);
  const [resendSecs,   setResendSecs]   = useState(0);

  // Price
  // The booking's price: each runner pays the category price in an individual category; a fixed team pays it once.
  // The server computes the same total (lib/it-run-category-rules.ts) and is authoritative.
  // Each category line is priced on its own. The server computes the same lines and is authoritative.
  const slots = slotsFor(participants.map(p => p.categoryId), config?.categories ?? []);
  const bookingLinesNow = bookingLines(countsFromCategoryIds(participants.map(p => p.categoryId)), config?.categories ?? []);
  const bookingTotalsNow = bookingTotals(bookingLinesNow);
  const lineSummary = bookingSummary(bookingLinesNow) || (selectedCat?.name ?? "");
  const basePrice = bookingTotalsNow.listPrice;
  // An early bird and a coupon are never combined; the server refuses the pair. The early bird's discount is
  // the one shown here, summed over the category lines that have one.
  const earlyBirdDiscount = bookingTotalsNow.discount;
  const discount   = earlyBirdDiscount || (coupon?.discount ?? 0);
  const finalPrice = finalPriceOverride ?? Math.max(0, basePrice - discount);

  // ── Load event config ──────────────────────────────────────────────────────
  useEffect(() => {
    fetch("/api/it-run/event-config")
      .then(r => r.json())
      .then((d: ItRunEventConfig) => { setConfig(d); setConfigLoading(false); })
      .catch(() => setConfigLoading(false));
  }, []);

  // ── Category selection ─────────────────────────────────────────────────────

  function selectCategory(cat: ItRunCategory) {
    // A different category is a different registration: drop anything tied to the previous one
    // (draft token, registration, payment order, coupon) so nothing leaks into it. The previous
    // draft stays open on the server; it is not changed.
    if (startsNewRegistration(selectedCat?.id, cat.id)) {
      setRegId("");
      setRegCode("");
      setDashboardUrl("");
      setParticipantIds([]);
      setRegCouponCode(null);
      setServerDraft(null);
      setServerSave("idle");
      setServerSavedAt(null);
      setServerSaveError("");
      setCoupon(null);
      setCouponCode("");
      try { localStorage.removeItem(DRAFT_TOKEN_KEY); } catch {}
    }
    const nextCounts = { [cat.id]: cat.participant_count };
    setCounts(nextCounts);
    setSelectedCat(cat);
    setParticipants(rebuildParticipants(nextCounts, config?.categories ?? [cat], [], id => emptyParticipant(id)));
    setPErrors(Array.from({ length: cat.participant_count }, () => ({})));
    setParticipantSubIdx(0);
    setDraftToResume(null); // clear resume banner when user picks a new category
    setCategoryNotice("");
    setStep(2);
  }

  // ── Pre-select category from URL ───────────────────────────────────────────
  // Skip if a v4 or v3 draft exists — the resume banner will handle restoration.
  useEffect(() => {
    if (!config) return;
    // The category the participant asked for always opens. A saved draft for a different category
    // never blocks it, and an invalid link never falls back to another category.
    let draftCategoryId: string | null = null;
    try {
      const raw = localStorage.getItem(DRAFT_KEY) ?? localStorage.getItem(DRAFT_KEY_V3);
      draftCategoryId = raw ? (JSON.parse(raw) as { selectedCatId?: string }).selectedCatId ?? null : null;
    } catch { /* unreadable draft: treat as none */ }

    const decision = decideUrlCategory(searchParams.get("category"), config.categories, draftCategoryId);
    if (decision.kind === "select") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- URL-driven selection: the link is the source of truth
      setCategoryNotice("");
      selectCategory(decision.category);
    } else if (decision.kind === "error") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- invalid link: show the reason on the category step
      setCategoryNotice(decision.message);
    }
    // "keep-draft": the resume banner restores the saved draft. "none": the category list is shown.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, config]);

  // ── Funnel monitoring: report the stage each time the wizard moves to a step (best effort, never blocks)
  useEffect(() => {
    const stageByStep: Partial<Record<number, FunnelStage>> = {
      1: "landing", 2: "category_selected", 3: "details_submitted", 4: "validation_passed", 6: "payment_initiated", 7: "confirmed",
    };
    const stage = stageByStep[step];
    if (stage) reportStage(stage);
  }, [step]);

  // ── Draft auto-save (v4 — event-scoped key, added version + eventSlug) ──────
  useEffect(() => {
    if (step > 1 && selectedCat) {
      try {
        const draftParticipants = participants.map(p => ({ ...p, companyIdFile: null }));
        const now = Date.now();
        localStorage.setItem(DRAFT_KEY, JSON.stringify({
          version:  4,
          eventSlug: "sprint-2",
          step, participantSubIdx, selectedCatId: selectedCat.id,
          participants: draftParticipants, couponCode,
          regId:      regId   || undefined,
          regCode:    regCode || undefined,
          participantIds: participantIds.length ? participantIds : undefined,
          regCouponCode,
          dashboardUrl: dashboardUrl || undefined,
          finalPrice: regId   ? finalPrice : undefined,
          savedAt:    now,
          expiresAt:  now + DRAFT_TTL_MS,
        } satisfies DraftRecord));
        setSaveStatus(isOffline ? "offline" : "saved");
      } catch {
        setSaveStatus("");
      }
    }
  }, [step, participantSubIdx, selectedCat, participants, couponCode, regId, regCode, participantIds, regCouponCode, dashboardUrl, isOffline, finalPrice]);

  // ── Draft restore — sets draftToResume so the user sees a resume banner ──────
  // The banner then calls applyDraft() or discardDraft() based on the user's choice.
  useEffect(() => {
    if (!config) return;
    try {
      // Prefer v4 key; fall back to v3 for backward compat (treated as v3 migration)
      const raw4 = localStorage.getItem(DRAFT_KEY);
      const raw3 = localStorage.getItem(DRAFT_KEY_V3);
      const raw  = raw4 ?? raw3;
      if (!raw) return;

      const d = JSON.parse(raw) as DraftRecord;
      if (!d.step || !d.selectedCatId) return;

      // Discard if expired (prefer expiresAt if present, else fall back to savedAt + TTL)
      const expiry = d.expiresAt ?? (d.savedAt ? d.savedAt + DRAFT_TTL_MS : 0);
      if (expiry && Date.now() > expiry) {
        try { localStorage.removeItem(DRAFT_KEY); localStorage.removeItem(DRAFT_KEY_V3); } catch {}
        return;
      }

      // Discard if category no longer exists or is sold out
      const cat = config.categories.find(c => c.id === d.selectedCatId);
      if (!cat || cat.is_soldout) return;

      // Store the draft — user will decide via the resume banner. A browser-only draft is not on the server, so it is
      // unsaved until the next save. The server copy (if any) replaces it below.
      setDraftToResume({ ...d, unsavedLocal: true });
    } catch { /* corrupted draft — ignore */ }
  }, [config]);

  // ── Clear draft on success ─────────────────────────────────────────────────
  useEffect(() => {
    if (step === 7) {
      try {
        localStorage.removeItem(DRAFT_KEY);
        localStorage.removeItem(DRAFT_KEY_V3); // also clear legacy key
      } catch { /* ignore */ }
    }
  }, [step]);

  // ── Offline detection ──────────────────────────────────────────────────────
  useEffect(() => {
    setIsOffline(!navigator.onLine);
    const goOnline  = () => { setIsOffline(false); setSaveStatus("saved"); };
    const goOffline = () => { setIsOffline(true);  setSaveStatus("offline"); };
    window.addEventListener("online",  goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online",  goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  // ── Cross-tab protection: discard draft changes from another tab if they are
  //    older than what this tab has already saved ──────────────────────────────
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== DRAFT_KEY || !e.newValue) return;
      try {
        const incoming = JSON.parse(e.newValue) as DraftRecord;
        // If this tab has a newer in-progress save, ignore the older write from the other tab.
        // The useEffect[step,…] will overwrite localStorage on the next state change anyway.
        if (step > 1 && incoming.savedAt && incoming.savedAt < Date.now() - 500) return;
      } catch {}
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [step]);

  // ── Session check on mount — skip email gate if already authenticated ─────────
  useEffect(() => {
    fetch("/api/auth/me")
      .then(r => r.ok ? r.json() : null)
      .then((d: { email?: string; firstName?: string } | null) => {
        if (d?.email) {
          const em = d.email.toLowerCase();
          setVerifiedEmail(em);
          setVerifiedFirstName(d.firstName ?? "");
          setEmailVerified(true);
          setIsReturningUser(true);
          fetch("/api/it-run/profile")
            .then(r => r.ok ? r.json() : null)
            .then((p: ProfileAutoFill | null) => { if (p) setProfileData(p); })
            .catch(() => {});
        }
      })
      .catch(() => {})
      .finally(() => setSessionChecked(true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Resend OTP countdown ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!resendAt) return;
    const tick = () => {
      const s = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
      setResendSecs(s);
      if (s === 0) clearInterval(id);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [resendAt]);

  // ── Auto-fill participant form when entering step 2 ───────────────────────────
  useEffect(() => {
    if (step !== 2 || !profileData || profileApplied) return;
    setProfileApplied(true);
    setParticipants(prev => {
      const copy = [...prev];
      const p = { ...copy[0] };
      if (!p.firstName)       p.firstName       = profileData.firstName;
      if (!p.lastName)        p.lastName        = profileData.lastName;
      if (!p.bibName)         p.bibName         = profileData.bibName || profileData.firstName;
      if (!p.mobile)          p.mobile          = prefillIndianMobile(profileData.mobile);
      if (!p.dob)             p.dob             = profileData.dob;
      if (!p.gender)          p.gender          = profileData.gender;
      if (!p.bloodGroup)      p.bloodGroup      = profileData.bloodGroup;
      if (!p.emergencyName)   p.emergencyName   = profileData.emergencyName;
      if (!p.emergencyPhone)  p.emergencyPhone  = profileData.emergencyPhone;
      if (!p.companyName)     p.companyName     = profileData.companyName;
      if (!p.tshirtSize)      p.tshirtSize      = profileData.tshirtSize;
      if (!p.foodPreference || p.foodPreference === "veg") {
        if (profileData.foodPreference) p.foodPreference = profileData.foodPreference;
      }
      copy[0] = p;
      return copy;
    });
  }, [step, profileData, profileApplied]);

  // Reset profileApplied when category changes so new category auto-fills properly
  useEffect(() => { setProfileApplied(false); }, [selectedCat]);

  // ── OTP email gate helpers ────────────────────────────────────────────────────

  function maskEmail(email: string): string {
    const [local, domain] = email.split("@");
    if (!local || !domain) return email;
    const visible = local.slice(0, 2);
    return `${visible}${"*".repeat(Math.max(2, local.length - 2))}@${domain}`;
  }

  async function sendOtp() {
    const em = gateEmail.trim().toLowerCase();
    if (!em || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
      setOtpError("Please enter a valid email address");
      return;
    }
    setSendingOtp(true);
    setOtpError("");
    try {
      const res = await fetch("/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "email", value: em, purpose: "event_register" }),
      });
      if (!res.ok) reportFailure("/api/auth/send-otp", res.status);
      const d = await res.json();
      if (!res.ok) { setOtpError(d.error ?? "Failed to send code"); return; }
      setOtpSent(true);
      setOtpInput("");
      setNeedsName(false);
      setResendAt(Date.now() + 60_000);
    } catch {
      reportFailure("/api/auth/send-otp", 0);
      setOtpError("Network error. Please try again.");
    } finally {
      setSendingOtp(false);
    }
  }

  async function verifyOtp(extraName?: string, extraMobile?: string) {
    const em   = gateEmail.trim().toLowerCase();
    const code = otpInput.trim();
    if (code.length !== 6) { setOtpError("Enter the 6-digit code"); return; }
    setVerifyingOtp(true);
    setOtpError("");
    try {
      const body: Record<string, string> = { email: em, code };
      if (extraName)   body.name   = extraName;
      if (extraMobile) body.mobile = extraMobile;
      const res = await fetch("/api/auth/complete-event-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) reportFailure("/api/auth/complete-event-verify", res.status);
      const d = await res.json();
      if (!res.ok) { setOtpError(d.error ?? "Verification failed"); return; }

      if (d.needs_profile) {
        // New user — collect name before account creation
        setNeedsName(true);
        return;
      }

      // Authenticated (new or existing) — fetch auto-fill, enter flow
      setVerifiedEmail(em);
      setVerifiedFirstName(d.user?.firstName ?? "");
      setEmailVerified(true);
      setIsReturningUser(!!d.user?.firstName && !extraName);
      fetch("/api/it-run/profile")
        .then(r => r.ok ? r.json() : null)
        .then((p: ProfileAutoFill | null) => { if (p) setProfileData(p); })
        .catch(() => {});
    } catch {
      reportFailure("/api/auth/complete-event-verify", 0);
      setOtpError("Network error. Please try again.");
    } finally {
      setVerifyingOtp(false);
    }
  }


  // ── Runners per category (step 1): continue to the participant details ──────
  // Details already entered are kept. Only the people in a category whose count changed are added or removed.
  function continueFromCounts() {
    // Once the registration exists the runners are fixed; the form only edits details
    if (regId) { setStep(2); return; }
    // Not open yet: nothing can be registered. The server refuses too; this stops the wizard at the first step.
    if (regNotYetOpen) return;
    const categories = config?.categories ?? [];
    const next = rebuildParticipants(counts, categories, participants, id => emptyParticipant(id));
    const primary = primaryCategory(next.map(p => p.categoryId), categories);
    if (next.length === 0 || !primary) return;
    const before = JSON.stringify(countsFromCategoryIds(participants.map(p => p.categoryId)));
    const after = JSON.stringify(countsFromCategoryIds(next.map(p => p.categoryId)));
    // A discount was worked out for the old total, so it is checked again
    if (before !== after) setCoupon(null);
    setParticipants(next);
    setPErrors(prev => next.map((_, i) => prev[i] ?? {}));
    setSelectedCat(primary);
    setParticipantSubIdx(0);
    setCategoryNotice("");
    setStep(2);
  }

  // ── Apply a saved draft (user clicked "Continue Registration") ─────────────
  function applyDraft(d: DraftRecord) {
    if (!config) return;
    const cat = config.categories.find(c => c.id === d.selectedCatId);
    if (!cat) return;

    setSelectedCat(cat);
    const restored = (d.participants ?? [emptyParticipant(d.selectedCatId)])
      .map(p => ({ ...p, altEmail: p.altEmail ?? "", categoryId: p.categoryId || d.selectedCatId, companyIdFile: null }));
    setParticipants(restored);
    setCounts(countsFromCategoryIds(restored.map(p => p.categoryId)));
    // What was restored is exactly what the server holds, so it is "Saved", not "Unsaved changes".
    // A newer browser copy is not on the server yet, so it stays "Unsaved changes" until the next save.
    setSavedKey(d.unsavedLocal ? "" : draftKeyOf(cat.id, d.couponCode ?? "", restored));
    setPErrors(Array.from({ length: d.participants?.length ?? 1 }, () => ({})));
    setParticipantSubIdx(0);
    setCouponCode(d.couponCode ?? "");
    setCoupon(null); // coupon must be revalidated — only the code text is restored
    setParticipantIds(d.participantIds ?? []);
    setRegCouponCode(d.regCouponCode !== undefined ? d.regCouponCode : (d.couponCode ?? ""));

    if (d.regId && d.regCode && d.step >= 6) {
      // Registration was already created; go straight to payment step
      setRegId(d.regId);
      setRegCode(d.regCode);
      setDashboardUrl(d.dashboardUrl ?? "");
      if (d.finalPrice !== undefined) setFinalPriceOverride(d.finalPrice);
      setStep(6);
    } else {
      // A draft saved past the details step may hold a blank BIB name. Return to that participant's details
      // instead of resuming at verification, review or payment with the name still missing.
      const bibProblem = firstBibNameProblem(restored.map(p => p.bibName));
      if (bibProblem && d.step >= 3) {
        setParticipantSubIdx(bibProblem.index);
        setPErrors(Array.from({ length: restored.length }, (_, i) =>
          i === bibProblem.index ? { bibName: labelParticipantMessage(i, restored.length, bibProblem.message) } : {}));
        setStep(2);
      } else {
        // Restore to the saved step (2–5); never skip back to step 1 or forward to 6+
        setStep(Math.min(Math.max(d.step, 2), 5));
      }
    }

    // Migrate from v3: write to v4 key immediately
    if (!localStorage.getItem(DRAFT_KEY)) {
      try { localStorage.removeItem(DRAFT_KEY_V3); } catch {}
    }

    setDraftToResume(null);
  }

  // ── Discard a saved draft (user clicked "Start New Registration") ──────────
  function discardDraft() {
    const token = serverDraft?.token ?? (() => { try { return localStorage.getItem(DRAFT_TOKEN_KEY) ?? ""; } catch { return ""; } })();
    try {
      localStorage.removeItem(DRAFT_KEY);
      localStorage.removeItem(DRAFT_KEY_V3);
      localStorage.removeItem(DRAFT_TOKEN_KEY);
    } catch {}
    // Close the server draft too, so "Start New Registration" cannot be undone by a later resume
    void fetch("/api/it-run/drafts/discard", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(token ? { token } : {}),
    }).catch(() => {});
    setServerDraft(null);
    setDraftToResume(null);
  }

  // ── Save progress to the server ────────────────────────────────────────────
  // Shows "Saved" only after the server confirms. One request at a time. Stale versions are refused.
  // Returns true only when the server has confirmed the save. Navigation waits for this.
  async function saveProgress(over?: { step?: number; participantSubIdx?: number }): Promise<boolean> {
    if (!selectedCat) return true; // nothing entered yet, so nothing to save
    if (savingRef.current) return false;
    savingRef.current = true;
    setServerSave("saving");
    setServerSaveError("");
    const keyAtSave = draftKeyOf(selectedCat.id, couponCode, participants);
    try {
      const body: Record<string, unknown> = {
        draft: {
          step: over?.step ?? step,
          participantSubIdx: over?.participantSubIdx ?? participantSubIdx,
          selectedCatId: selectedCat.id,
          couponCode,
          participants: participants.map(p => ({ ...p, companyIdFile: null })),
        },
      };
      if (serverDraft) {
        body.token = serverDraft.token;
        body.expectedVersion = serverDraft.version;
      }
      const res = await fetch("/api/it-run/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await res.json().catch(() => ({})) as {
        token?: string; version?: number; savedAt?: string; error?: string; code?: string;
      };

      if (!res.ok || typeof d.version !== "number" || !d.savedAt) {
        if (d.code === "DRAFT_CONVERTED" || d.code === "DRAFT_EXPIRED" || d.code === "DRAFT_NOT_FOUND") {
          // The saved draft is closed. Forget it so a new save starts a fresh draft.
          try { localStorage.removeItem(DRAFT_TOKEN_KEY); } catch {}
          setServerDraft(null);
        }
        setServerSave("error");
        setServerSaveError(d.error ?? "We couldn't save your progress. Please try again.");
        return false;
      }

      const token = d.token ?? serverDraft?.token;
      if (!token) throw new Error("No draft token returned");
      try { localStorage.setItem(DRAFT_TOKEN_KEY, token); } catch {}
      const savedAtMs = new Date(d.savedAt).getTime();
      setServerDraft({ token, version: d.version, savedAt: savedAtMs });
      setServerSavedAt(savedAtMs);
      setSavedKey(keyAtSave);
      setServerSave("saved");
      return true;
    } catch {
      setServerSave("error");
      setServerSaveError("No connection. Your progress is still on this device. Tap Retry when you're back online.");
      return false;
    } finally {
      savingRef.current = false;
    }
  }

  // ── Save when the page is hidden ─────────────────────────────────────────────
  // Phones pause or discard a page when the user switches apps, often before Next or Save is tapped. Unsent details
  // are sent in the background (keepalive). When the page is shown again the page asks the server for the version: a
  // background save counts only if it moved the version by exactly one. Otherwise the details stay "Unsaved changes".
  const backgroundSave = useRef<{ key: string; version: number; token: string } | null>(null);
  const latestForBackground = useRef({ selectedCat, couponCode, step, participantSubIdx, participants, serverDraft, savedKey });
  latestForBackground.current = { selectedCat, couponCode, step, participantSubIdx, participants, serverDraft, savedKey };

  useEffect(() => {
    function onVisibilityChange() {
      const now = latestForBackground.current;
      if (document.visibilityState === "hidden") {
        if (!now.selectedCat || now.step <= 1 || !now.serverDraft || savingRef.current) return;
        const key = draftKeyOf(now.selectedCat.id, now.couponCode, now.participants);
        if (key === now.savedKey) return; // nothing unsent
        const expectedVersion = now.serverDraft.version;
        const token = now.serverDraft.token;
        backgroundSave.current = { key, version: expectedVersion + 1, token };
        void fetch("/api/it-run/drafts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          keepalive: true,
          body: JSON.stringify({
            draft: {
              step: now.step,
              participantSubIdx: now.participantSubIdx,
              selectedCatId: now.selectedCat.id,
              couponCode: now.couponCode,
              participants: now.participants.map(p => ({ ...p, companyIdFile: null })),
            },
            token,
            expectedVersion,
          }),
        }).then(async res => {
          if (!res.ok) return;
          const d = await res.json().catch(() => ({})) as { version?: number; savedAt?: string };
          if (typeof d.version === "number" && d.savedAt && d.version === expectedVersion + 1) {
            const savedAtMs = new Date(d.savedAt).getTime();
            setServerDraft({ token, version: d.version, savedAt: savedAtMs });
            setServerSavedAt(savedAtMs);
            setSavedKey(key);
            setServerSave("saved");
            backgroundSave.current = null;
          }
        }).catch(() => { /* not confirmed: confirmed later on return, or saved by the user */ });
        return;
      }

      // Shown again: confirm a background save that finished while the page was away
      const pending = backgroundSave.current;
      if (!pending) return;
      fetch(`/api/it-run/drafts?t=${encodeURIComponent(pending.token)}`, { cache: "no-store" })
        .then(async res => {
          if (!res.ok) return;
          const d = await res.json().catch(() => ({})) as { version?: number; savedAt?: string };
          if (typeof d.version !== "number" || !d.savedAt) return;
          if (d.version === pending.version) {
            const savedAtMs = new Date(d.savedAt).getTime();
            setServerDraft({ token: pending.token, version: d.version, savedAt: savedAtMs });
            setServerSavedAt(savedAtMs);
            setSavedKey(pending.key);
            setServerSave("saved");
            backgroundSave.current = null;
          } else {
            // The background save did not land, or another save moved the version. The normal save path handles it.
            backgroundSave.current = null;
          }
        })
        .catch(() => { /* try again on the next show */ });
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  // ── Save, then move ─────────────────────────────────────────────────────────
  // Every step change goes through here: the details are saved first, and the step changes only after the
  // server confirms. A failed save keeps the participant on the current step and remembers the move, so
  // "Retry save" completes it.
  const moveGate = useRef(createMoveGate()).current;

  // The header's measured height. The content and the offline notice are offset from it (--reg-header-h).
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => publishBottomBarHeight(headerRef.current, "--reg-header-h"), []);

  async function persistThen(target: { step: number; participantSubIdx?: number }, navigate: () => void): Promise<void> {
    // A save already in flight (from the header button) finishes first, then this move runs
    for (let i = 0; i < 100 && savingRef.current; i++) await new Promise(r => setTimeout(r, 100));
    await moveGate.run(target, saveProgress, navigate);
  }

  // Retry repeats a failed move with the current details; with no move waiting, it just saves
  function retrySave() {
    void (async () => {
      const retried = moveGate.retry(saveProgress);
      if (retried === null) await saveProgress();
      else await retried;
    })();
  }

  // ── Resume from the server draft ───────────────────────────────────────────
  // A saved draft in the browser token, or the signed-in account's latest draft, is offered via the
  // same resume banner. The server version is the truth. Local storage is only a cache.
  useEffect(() => {
    if (!config) return;
    let active = true;
    void (async () => {
      let token = "";
      try { token = localStorage.getItem(DRAFT_TOKEN_KEY) ?? ""; } catch {}

      type Found = { token: string; draft: Record<string, unknown>; version: number; savedAt: string; expiresAt: string };
      let found: Found | null = null;

      try {
        if (token) {
          const res = await fetch(`/api/it-run/drafts?t=${encodeURIComponent(token)}`, { cache: "no-store" });
          if (res.ok) {
            const d = await res.json() as Omit<Found, "token">;
            found = { token, ...d };
          } else if (res.status === 404 || res.status === 409 || res.status === 410 || res.status === 400) {
            // Closed, expired, or unknown: forget the browser copy
            try { localStorage.removeItem(DRAFT_TOKEN_KEY); } catch {}
          } else {
            return; // server error: keep the local draft and do not guess
          }
        }
        if (!found) {
          const res = await fetch("/api/it-run/drafts/mine", { cache: "no-store" });
          if (res.ok) {
            const d = await res.json() as { token?: string; draft: Record<string, unknown> | null; version?: number; savedAt?: string; expiresAt?: string };
            if (d.draft && d.token && typeof d.version === "number" && d.savedAt) {
              found = { token: d.token, draft: d.draft, version: d.version, savedAt: d.savedAt, expiresAt: d.expiresAt ?? d.savedAt };
            }
          }
        }
      } catch {
        return; // offline: the local draft (if any) still resumes below
      }

      if (!active || !found) return;
      const d = found.draft as unknown as DraftRecord;
      const cat = config.categories.find(c => c.id === d.selectedCatId);
      // Revalidate on resume: category must still exist and not be sold out
      if (!cat || cat.is_soldout) return;

      // The browser copy is newer when the last edits were never sent to the server (the server copy only changes on
      // Next or Save). In that case the newer browser copy is offered, and the server version is kept, so the next save
      // sends those edits. The browser copy counts only when it is the same draft (same token) and the same category.
      const serverSavedMs = new Date(found.savedAt).getTime();
      let newerLocal: DraftRecord | null = null;
      try {
        const rawLocal = localStorage.getItem(DRAFT_KEY);
        const sameDraft = localStorage.getItem(DRAFT_TOKEN_KEY) === found.token;
        if (rawLocal && sameDraft) {
          const local = JSON.parse(rawLocal) as DraftRecord;
          if (local.selectedCatId === d.selectedCatId && typeof local.savedAt === "number" && local.savedAt > serverSavedMs) {
            newerLocal = local;
          }
        }
      } catch { /* unreadable browser copy: the server copy is used */ }

      try { localStorage.setItem(DRAFT_TOKEN_KEY, found.token); } catch {}
      setServerDraft({ token: found.token, version: found.version, savedAt: serverSavedMs });
      setServerSavedAt(serverSavedMs);
      setDraftToResume({
        ...(newerLocal ?? d),
        savedAt: serverSavedMs,
        expiresAt: new Date(found.expiresAt).getTime(),
        unsavedLocal: newerLocal !== null,
      });
    })();
    return () => { active = false; };
  }, [config]);

  // ── Participant field update ───────────────────────────────────────────────

  function updateParticipant(idx: number, field: keyof Participant, val: string | File | null) {
    setParticipants(prev => {
      const copy = [...prev]; copy[idx] = { ...copy[idx], [field]: val }; return copy;
    });
    // Clear the error for this field as the user edits
    setPErrors(prev => {
      const c = [...prev]; c[idx] = { ...c[idx], [field]: undefined }; return c;
    });
  }

  // ── Company ID upload ──────────────────────────────────────────────────────

  const uploadCompanyId = useCallback(async (idx: number, original: File) => {
    setUploading(prev => [...prev, idx]);
    try {
      // Large photos are shrunk here first, so they fit the host's request limit
      const prepared = await prepareCompanyIdFile(original);
      if (!prepared.ok) {
        updateParticipant(idx, "companyIdUrl", "error");
        return;
      }
      const form = new FormData();
      form.append("file", prepared.file);
      form.append("participantIdx", String(idx));
      const res  = await fetch("/api/it-run/upload/company-id", { method: "POST", body: form });
      if (!res.ok) reportFailure("/api/it-run/upload/company-id", res.status);
      const data = await res.json();
      updateParticipant(idx, "companyIdUrl", data.url ?? "error");
    } catch {
      reportFailure("/api/it-run/upload/company-id", 0);
      updateParticipant(idx, "companyIdUrl", "error");
    } finally {
      setUploading(prev => prev.filter(i => i !== idx));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Validation — validates one participant by index ────────────────────────

  function validateParticipant(idx: number): boolean {
    if (!selectedCat) return false;
    const p     = participants[idx];
    const child = slots[idx]?.isChild ?? false;
    const e: ParticipantErrors = {};
    let valid = true;

    // Name: allow letters, spaces, hyphens, apostrophes, dots, accented/Unicode chars;
    // reject empty or symbol-only strings (e.g. "---", "!!!")
    // Shared name policy (same rules the API enforces). Invalid names stop the participant here.
    const first = checkPersonName(p.firstName, "first name");
    if (!first.ok) { e.firstName = first.message; valid = false; }
    const last = checkPersonName(p.lastName, "last name");
    if (!last.ok) { e.lastName = last.message; valid = false; }
    const bib = checkBibName(p.bibName);
    if (!bib.ok) { e.bibName = bib.message; valid = false; }
    if (!p.gender)            { e.gender    = "Required"; valid = false; }
    // Date of birth: same rules as the server (strict calendar date, not in the future,
    // age on the event date). The server re-checks every participant before registering.
    if (!config) {
      e.dob = "Event details are still loading. Please try again."; valid = false;
    } else {
      const eventDate = parseCalendarDate(config.event.event_date);
      const dobCheck  = eventDate
        ? validateDateOfBirth(p.dob, { isChild: child, eventDate, today: todayInIST() })
        : { ok: false as const, message: "Event date is unavailable. Please try again later." };
      if (!dobCheck.ok) { e.dob = dobCheck.message; valid = false; }
    }
    if (!normalizeIndianPhone(p.mobile)) {
      e.mobile = "Enter a valid 10-digit Indian mobile number"; valid = false;
    }
    if (!p.bloodGroup)  { e.bloodGroup  = "Required"; valid = false; }
    if (!p.tshirtSize)  { e.tshirtSize  = "Required"; valid = false; }

    // Optional alternative email: trimmed, and checked only when given
    const alt = normalizeAltEmail(p.altEmail);
    if (!alt.ok) { e.altEmail = alt.message; valid = false; }

    // Email: required for adults; for a child it is optional but must be valid if given
    if (!child && !p.email?.trim()) {
      e.email = "Email address is required"; valid = false;
    } else if (p.email?.trim() && !isValidEmail(p.email)) {
      e.email = "Please enter a valid email address"; valid = false;
    }

    if (!child) {
      const emergency = checkPersonName(p.emergencyName, "emergency contact name");
      if (!emergency.ok) { e.emergencyName = emergency.message; valid = false; }
      // Same rule the server applies: a valid 10-digit number that is not the participant's own mobile
      if (!p.emergencyPhone.trim()) {
        e.emergencyPhone = "Required"; valid = false;
      } else if (!normalizeIndianPhone(p.emergencyPhone)) {
        e.emergencyPhone = "Enter a valid 10-digit contact number"; valid = false;
      } else if (emergencyMatchesMobile(p.mobile, p.emergencyPhone)) {
        e.emergencyPhone = "Emergency contact number must be different from your mobile number"; valid = false;
      }
      // Company names are not person names: they keep their own rule (must contain a letter)
      const companyHasLetter = /[\p{L}]/u;
      if (!p.companyName.trim() || !companyHasLetter.test(p.companyName)) {
        e.companyName = "Enter a valid company name"; valid = false;
      }
    }


    if (!valid) scrollToErrorRef.current = true;
    setPErrors(prev => { const c = [...prev]; c[idx] = e; return c; });
    return valid;
  }

  // The server rejected a participant's details on save. Return to that participant's details step with the message
  // beside the field. The entered details stay as they are.
  function returnToParticipantError(idx: number, field: string, message: string) {
    setSubmitError("");
    setParticipantSubIdx(idx);
    scrollToErrorRef.current = true;
    setPErrors(prev => {
      const c = [...prev];
      c[idx] = { [field]: message } as ParticipantErrors;
      return c;
    });
    setStep(2);
  }

  // ── Participant step navigation ────────────────────────────────────────────

  function handleParticipantBack() {
    // Back saves the current details first; it moves only when the save is confirmed
    if (participantSubIdx > 0) {
      const prev = participantSubIdx - 1;
      void persistThen({ step: 2, participantSubIdx: prev }, () => setParticipantSubIdx(prev));
    } else {
      void persistThen({ step: 1 }, () => setStep(1));
    }
  }

  // Blur check for one name field. Shows the field's message as soon as the participant leaves it.
  function validateNameField(idx: number, field: "firstName" | "lastName" | "bibName" | "emergencyName") {
    const p = participants[idx];
    if (!p) return;
    const result =
      field === "bibName" ? checkBibName(p.bibName) :
      checkPersonName(p[field], field === "firstName" ? "first name" : field === "lastName" ? "last name" : "emergency contact name");
    setPErrors(prev => {
      const next = [...prev];
      const current: Record<string, string | undefined> = { ...(next[idx] ?? {}) };
      if (result.ok) delete current[field]; else current[field] = result.message;
      next[idx] = current as ParticipantErrors;
      return next;
    });
  }

  // Company step: every adult must upload a company or government-issued ID before continuing.
  function handleCompanyNext() {
    setCompanyError("");
    for (let idx = 0; idx < participants.length; idx++) {
      const isChild = slots[idx]?.isChild ?? false;
      // A draft saved before this choice existed: an uploaded document means "upload"
      const p = participants[idx];
      const err = idUploadError(p.companyIdUrl, isChild);
      if (err) {
        const label = slots[idx]?.label ?? `Participant ${idx + 1}`;
        setCompanyError(`${label}: ${err}`);
        return;
      }
    }
    void persistThen({ step: 4 }, () => {
      setReturnToReview(false);
      setStep(4);
    });
  }

  // Every participant's BIB name is checked before the details step hands over to verification, review or payment.
  // If one is missing, the participant is sent back to their details with the message beside the field.
  function bibNamesReady(): boolean {
    const problem = firstBibNameProblem(participants.map(p => p.bibName));
    if (!problem) return true;
    returnToParticipantError(problem.index, "bibName", labelParticipantMessage(problem.index, participants.length, problem.message));
    return false;
  }

  function handleParticipantNext() {
    setSubmitError("");
    if (!validateParticipant(participantSubIdx)) return;
    if (!bibNamesReady()) return;
    if (returnToReview) {
      void persistThen({ step: 4 }, () => {
        setReturnToReview(false);
        setStep(4);
      });
      return;
    }
    // Use actual participants array length instead of category.participant_count
    // This allows SOLO categories to have N participants
    const lastIdx = participants.length - 1;
    if (participantSubIdx < lastIdx) {
      const next = participantSubIdx + 1;
      void persistThen({ step: 2, participantSubIdx: next }, () => setParticipantSubIdx(next));
    } else {
      void persistThen({ step: 3 }, () => setStep(3));
    }
  }


  // ── Edit-from-review handlers ──────────────────────────────────────────────

  function editParticipant(idx: number) {
    void persistThen({ step: 2, participantSubIdx: idx }, () => {
      setParticipantSubIdx(idx);
      setReturnToReview(true);
      setStep(2);
    });
  }

  function editVerification() {
    void persistThen({ step: 3 }, () => {
      setReturnToReview(true);
      setStep(3);
    });
  }

  function editCategory() {
    // Category change resets participants — don't set returnToReview
    void persistThen({ step: 1 }, () => {
      setReturnToReview(false);
      setStep(1);
    });
  }

  function editCoupon() {
    void persistThen({ step: 5 }, () => {
      setReturnToReview(true);
      setStep(5);
    });
  }

  // ── Coupon validation ──────────────────────────────────────────────────────

  async function validateCoupon() {
    if (!couponCode.trim() || !selectedCat) return;
    setCouponLoading(true);
    setCouponError("");
    try {
      const res  = await fetch("/api/it-run/coupons/validate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: couponCode.trim().toUpperCase(), categoryId: selectedCat.id, amount: finalPrice }),
      });
      if (!res.ok) reportFailure("/api/it-run/coupons/validate", res.status);
      const data = await res.json();
      if (!res.ok) { setCouponError(data.error ?? "Invalid coupon"); return; }
      setCoupon(data);
    } catch {
      reportFailure("/api/it-run/coupons/validate", 0);
      setCouponError("Failed to validate coupon");
    } finally {
      setCouponLoading(false);
    }
  }

  // ── Submit registration ────────────────────────────────────────────────────

  async function submitRegistration() {
    if (!selectedCat) return;
    // No registration, order or charge while a required BIB name is missing. The server checks it too.
    if (!bibNamesReady()) return;
    // Payment does not begin while the entered details are unsaved. A failed save shows its message and stops here.
    if (!(await saveProgress({ step: 5 }))) return;
    setSubmitting(true);
    setSubmitError("");

    // Save draft explicitly BEFORE the API call so all entered data is preserved
    // if the network drops mid-request. The useEffect save is async; this is synchronous.
    try {
      const now = Date.now();
      localStorage.setItem(DRAFT_KEY, JSON.stringify({
        version: 4, eventSlug: "sprint-2",
        step, participantSubIdx, selectedCatId: selectedCat.id,
        participants: participants.map(p => ({ ...p, companyIdFile: null })),
        couponCode,
        savedAt: now, expiresAt: now + DRAFT_TTL_MS,
      } satisfies DraftRecord));
    } catch {}

    try {
      // A registration already exists (the participant came back to edit): update it, never create a second one
      if (regId) {
        if (participantIds.length !== participants.length) {
          setSubmitError("We need to refresh your registration before saving these changes. Please reload the page and continue.");
          return;
        }
        // The payment order's price is fixed. A different discount code would show a price that does not match the charge.
        const norm = (s: string | null | undefined) => (s ?? "").trim().toUpperCase();
        if (norm(couponCode) !== norm(regCouponCode)) {
          setSubmitError("Your discount code can't be changed once the registration has been created. Start a new registration to use a different code.");
          return;
        }
        const editRes = await fetch("/api/it-run/register", {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            registrationId:   regId,
            registrationCode: regCode,
            categoryId:       selectedCat.id,
            participants: participants.map((p, idx) => ({
              id:                participantIds[idx],
              type:              slots[idx]?.role ?? "solo",
              firstName:         p.firstName,
              lastName:          p.lastName,
              bibName:           p.bibName,
              gender:            p.gender,
              dob:               p.dob,
              email:             p.email,
              altEmail:          p.altEmail,
              mobile:            p.mobile,
              bloodGroup:        p.bloodGroup,
              emergencyName:     p.emergencyName,
              emergencyPhone:    p.emergencyPhone,
              companyName:       p.companyName,
              employeeId:        p.employeeId,
              companyIdUrl:      p.companyIdUrl,
              idDocumentType:    p.idDocType ?? "company",
              tshirtSize:        p.tshirtSize,
              medicalConditions: p.medicalConditions,
              foodPreference:    p.foodPreference,
            })),
          }),
        });
        const editData = await editRes.json().catch(() => ({})) as { error?: string; field?: string; participant_index?: number };
        if (!editRes.ok) {
          reportFailure("/api/it-run/register", editRes.status);
          if (editData.field && typeof editData.participant_index === "number") {
            returnToParticipantError(editData.participant_index, editData.field, editData.error ?? "Please check this field.");
          } else {
            setSubmitError(editData.error ?? "We couldn't save your changes. Please try again.");
          }
          return;
        }
        // Same registration and the same payment order, so go straight back to payment
        setStep(6);
        return;
      }

      const res  = await fetch("/api/it-run/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          categoryId:   selectedCat.id,
          couponId:     coupon?.id ?? null,
          // Lets the server close this draft once the registration exists (never changes the registration)
          draftToken:   serverDraft?.token ?? (() => { try { return localStorage.getItem(DRAFT_TOKEN_KEY); } catch { return null; } })(),
          participants: participants.map((p, idx) => ({
            categoryId:        p.categoryId,
            type:              slots[idx]?.role ?? "solo",
            firstName:         p.firstName,
            lastName:          p.lastName,
            bibName:           p.bibName,
            gender:            p.gender,
            dob:               p.dob,
            email:             p.email,
            altEmail:          p.altEmail,
            mobile:            p.mobile,
            bloodGroup:        p.bloodGroup,
            emergencyName:     p.emergencyName,
            emergencyPhone:    p.emergencyPhone,
            companyName:       p.companyName,
            employeeId:        p.employeeId,
            companyIdUrl:      p.companyIdUrl,
            idDocumentType:    p.idDocType ?? "company",
            tshirtSize:        p.tshirtSize,
            medicalConditions: p.medicalConditions,
            foodPreference:    p.foodPreference,
          })),
        }),
      });
      if (!res.ok) reportFailure("/api/it-run/register", res.status);
      const data = await res.json();
      if (!res.ok) {
        if (data.field && typeof data.participant_index === "number") {
          returnToParticipantError(data.participant_index, data.field, data.error ?? "Please check this field.");
        } else {
          setSubmitError(data.error ?? "Registration failed");
        }
        return;
      }
      setRegCode(data.registrationCode);
      setDashboardUrl(data.dashboardUrl ?? "");
      setRegId(data.registrationId);
      setParticipantIds(data.participantIds ?? []);
      setRegCouponCode(couponCode ?? "");
      // Nothing to pay for this one (a 100% coupon). Alone it goes straight to success; with paid registrations
      // waiting in this checkout, the payment for those is still shown.
      if (data.finalPrice === 0 && sessionRegs.length === 0) { setStep(7); return; }
      setStep(6);
    } catch {
      reportFailure("/api/it-run/register", 0);
      setSubmitError("Network error. Your information is saved — check your connection and try again.");
    } finally {
      setSubmitting(false);
    }
  }

  // The registrations this payment covers: the ones already submitted plus the current one, free ones excluded
  // (a free registration is already confirmed and needs no payment)
  const payRegs = payableCheckout(sessionRegs, regId ? { id: regId, code: regCode, finalPrice, categoryName: selectedCat?.name ?? "" } : null);
  const payTotal = payRegs ? payRegs.reduce((sum, r) => sum + r.finalPrice, 0) : finalPrice;

  // ── Payment ────────────────────────────────────────────────────────────────

  async function initiatePayment() {
    setSubmitting(true);
    setSubmitError("");
    try {
      await loadRazorpay();
      const res  = await fetch("/api/it-run/payment/create-order", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payRegs ? { registrationIds: payRegs.map(r => r.id) } : { registrationId: regId }),
      });
      if (!res.ok) reportFailure("/api/it-run/payment/create-order", res.status);
      const data = await res.json();
      if (!res.ok) { setSubmitError(data.error ?? "Could not create payment"); return; }

      const rz = new window.Razorpay({
        key:         data.key,
        amount:      data.amount,
        currency:    "INR",
        order_id:    data.orderId,
        name:        "Connected Steps",
        description: `${config?.event.title ?? "The IT Run Sprint-2"} — ${payRegs && payRegs.length > 1 ? `${payRegs.length} registrations` : (selectedCat?.name ?? "Registration")}`,
        image:       "/logo.png",
        prefill: {
          email:   participants[0]?.email,
          contact: participants[0]?.mobile,
          name:    `${participants[0]?.firstName ?? ""} ${participants[0]?.lastName ?? ""}`.trim(),
        },
        theme: { color: "#C2410C" },
        handler: async (response: Record<string, string>) => {
          await verifyPayment(response.razorpay_payment_id, response.razorpay_order_id, response.razorpay_signature);
        },
        modal: { ondismiss: () => { setSubmitting(false); } },
      });
      rz.open();
    } catch {
      reportFailure("/api/it-run/payment/create-order", 0);
      setSubmitError("Payment setup failed. Please try again.");
      setSubmitting(false);
    }
  }

  async function verifyPayment(paymentId: string, orderId: string, signature: string) {
    try {
      const res  = await fetch("/api/it-run/payment/verify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payRegs
          ? { registrationIds: payRegs.map(r => r.id), paymentId, orderId, signature }
          : { registrationId: regId, paymentId, orderId, signature }),
      });
      if (!res.ok) reportFailure("/api/it-run/payment/verify", res.status);
      const data = await res.json();
      if (!res.ok) { setSubmitError(data.error ?? "Payment verification failed"); return; }
      setPaymentDone(true);
      setStep(7);
    } catch {
      reportFailure("/api/it-run/payment/verify", 0);
      setSubmitError("Verification failed. Contact support if payment was deducted.");
    } finally {
      setSubmitting(false);
    }
  }

  // ── Derived ────────────────────────────────────────────────────────────────

  const regClosed = config?.event.registration_closes_at
    ? Date.now() > new Date(config.event.registration_closes_at).getTime()
    : false;
  // Registration opens at the configured time (IST). Before it, the form can be looked at but nothing can be submitted.
  const regOpensAt = config?.event.registration_opens_at ?? null;
  const regNotYetOpen = !!regOpensAt && Date.now() < new Date(regOpensAt).getTime();
  const eventTitle = config?.event.title ?? "The IT Run Sprint-2";

  // ── Render ─────────────────────────────────────────────────────────────────

  // Saved status: "Saved" only after the server confirmed the current details
  const currentDraftKey = draftKeyOf(selectedCat?.id ?? null, couponCode, participants);
  const hasContent = participants.some(p => p.firstName.trim() !== "" || p.lastName.trim() !== "");
  const dirty = savedKey === null ? hasContent : currentDraftKey !== savedKey;
  const status = saveStatusFor({
    state: serverSave, error: serverSaveError, savedAt: serverSavedAt, dirty, hasContent,
    offline: saveStatus === "offline",
  }, ms => new Date(ms).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }));

  return (
    <div style={{ background: BG, color: "#0F172A", fontFamily: "'Inter',system-ui,sans-serif", minHeight: "100vh" }}>
      <EventWatermark />

      {/* Nav */}
      <nav ref={headerRef} style={{
        position: "fixed", top: 0, left: 0, right: 0, zIndex: 100,
        background: "rgba(255,255,255,0.97)", backdropFilter: "blur(20px)",
        borderBottom: "1px solid rgba(232, 98, 10, 0.15)",
        // Grows with its content (the save status can wrap on narrow screens); content offsets follow --reg-header-h
        minHeight: 52, display: "flex", alignItems: "center", flexWrap: "wrap", rowGap: 6,
        padding: "8px clamp(1rem,4vw,2rem)", justifyContent: "space-between",
      }}>
        <Link href="/it-run" style={{ display: "flex", alignItems: "center", gap: 8, textDecoration: "none" }}>
          <div style={{ width: 32, height: 32, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <Image src="/events/it-run-sprint-2/IT Run Sprint-2 Logo.png" alt="The IT Run Sprint-2" width={28} height={28} style={{ objectFit: "contain" }} />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#0F172A", lineHeight: 1.2 }}>THE IT RUN</div>
            <div style={{ fontSize: 9, color: "#C2410C", fontWeight: 600 }}>SPRINT-2</div>
          </div>
        </Link>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {step > 1 && step < 7 && (
            <span role="status" aria-live="polite" style={{ fontSize: 11, color: status.tone === "error" ? "#DC2626" : status.tone === "ok" ? "#059669" : "#64748B", maxWidth: 220, textAlign: "right" }}>
              {status.text}
            </span>
          )}
          {step > 1 && step < 7 && (
            <button
              onClick={retrySave}
              disabled={serverSave === "saving"}
              style={{
                fontSize: 12, fontWeight: 700, padding: "7px 12px", borderRadius: 8, fontFamily: "inherit",
                background: serverSave === "saving" ? "rgba(232,98,10,0.08)" : "rgba(232,98,10,0.15)",
                border: "1px solid rgba(232,98,10,0.4)", color: "#C2410C",
                cursor: serverSave === "saving" ? "wait" : "pointer", whiteSpace: "nowrap",
              }}
            >
              {serverSave === "error" ? "Retry save" : "Save progress"}
            </button>
          )}
          {step < 7 && (
            <Link href="/it-run" style={{ fontSize: 12, color: "#64748B", textDecoration: "none" }}>
              Cancel
            </Link>
          )}
        </div>
      </nav>

      {/* Offline banner */}
      {isOffline && step < 7 && (
        <div style={{
          position: "fixed", top: "var(--reg-header-h, 52px)", left: 0, right: 0, zIndex: 99,
          background: "rgba(217,119,6,0.08)", borderBottom: "1px solid rgba(217,119,6,0.18)",
          padding: "8px clamp(1rem,4vw,2rem)", fontSize: 13, color: "#B45309", textAlign: "center" as const,
        }}>
          You&rsquo;re offline. Your registration details are saved on this device and will be restored when you reconnect.
        </div>
      )}

      {/* Registration not yet open banner */}
      {regNotYetOpen && step === 1 && (
        <div role="status" style={{
          position: "fixed", top: "var(--reg-header-h, 52px)", left: 0, right: 0, zIndex: 99,
          background: "rgba(217,119,6,0.08)", borderBottom: "1px solid rgba(217,119,6,0.2)",
          padding: "8px clamp(1rem,4vw,2rem)", fontSize: 13, color: "#B45309", textAlign: "center" as const,
        }}>
          Registration opens on {formatIst(regOpensAt!)}.
        </div>
      )}

      {/* Registration closed banner */}
      {regClosed && step === 1 && (
        <div style={{
          position: "fixed", top: "var(--reg-header-h, 52px)", left: 0, right: 0, zIndex: 99,
          background: "rgba(220,38,38,0.08)", borderBottom: "1px solid rgba(220,38,38,0.18)",
          padding: "8px clamp(1rem,4vw,2rem)", fontSize: 13, color: "#DC2626", textAlign: "center" as const,
        }}>
          Registration for this event is now closed.
        </div>
      )}

      {/* Loading gate */}
      {!sessionChecked && (
        <div style={{ maxWidth: 640, margin: "0 auto", padding: "calc(var(--reg-header-h, 52px) + 2rem) clamp(1rem,5vw,2rem)", minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div style={{ textAlign: "center" as const }}>
            <div style={{ width: 32, height: 32, border: "3px solid #E2E8F0", borderTopColor: ACCENT, borderRadius: "50%", animation: "spin 0.8s linear infinite", margin: "0 auto 12px" }} />
            <div style={{ fontSize: 14, color: "#64748B" }}>Loading…</div>
          </div>
        </div>
      )}

      {/* Email gate */}
      {sessionChecked && !emailVerified && (
        <div style={{ maxWidth: 480, margin: "0 auto", padding: `calc(var(--reg-header-h, 52px) + clamp(2rem,6vw,3rem)) clamp(1rem,5vw,2rem) clamp(2rem,6vw,3rem)`, minHeight: "100vh" }}>

          {/* Email input */}
          {!otpSent && (
            <div>
              <div style={{ marginBottom: 32, textAlign: "center" as const }}>
                <div style={{ fontSize: 11, color: "#C2410C", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.1em", marginBottom: 12 }}>
                  Email Verification
                </div>
                <h1 style={{ fontSize: "clamp(1.4rem,4vw,1.8rem)", fontWeight: 800, color: "#0F172A", margin: "0 0 10px" }}>
                  Verify your email to register
                </h1>
                <p style={{ fontSize: 14, color: "#64748B", margin: 0, lineHeight: 1.6 }}>
                  Enter your email to receive a one-time code. Existing accounts will have their details pre-filled.
                </p>
              </div>
              <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
                <label htmlFor="gate-email" style={{ ...LABEL_S, marginBottom: 0 }}>
                  Email <span style={{ color: ACCENT, marginLeft: 3 }}>*</span>
                </label>
                <input
                  id="gate-email"
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  placeholder="your@email.com"
                  value={gateEmail}
                  onChange={e => { setGateEmail(e.target.value); setOtpError(""); }}
                  onKeyDown={e => { if (e.key === "Enter") void sendOtp(); }}
                  autoFocus
                  style={{
                    width: "100%", padding: "14px 16px", background: "#F8FAFC",
                    border: "1px solid #CBD5E1", borderRadius: 12,
                    color: "#0F172A", fontSize: 16, fontFamily: "inherit", outline: "none",
                    boxSizing: "border-box" as const,
                  }}
                />
                {otpError && <div style={{ fontSize: 13, color: "#DC2626" }}>{otpError}</div>}
                <button
                  onClick={() => void sendOtp()}
                  disabled={sendingOtp}
                  style={{
                    padding: "14px 24px", background: sendingOtp ? "rgba(232,98,10,0.5)" : ACCENT,
                    border: "none", borderRadius: 12, color: "#fff", fontSize: 15, fontWeight: 700,
                    cursor: sendingOtp ? "not-allowed" : "pointer", fontFamily: "inherit",
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
                  }}>
                  {sendingOtp && <div style={{ width: 16, height: 16, border: "2px solid rgba(255,255,255,0.3)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />}
                  {sendingOtp ? "Sending…" : "Send Verification Code"}
                </button>
              </div>
            </div>
          )}

          {/* OTP input */}
          {otpSent && !needsName && (
            <div>
              <div style={{ marginBottom: 32, textAlign: "center" as const }}>
                <div style={{ fontSize: 11, color: "#C2410C", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.1em", marginBottom: 12 }}>
                  Check Your Inbox
                </div>
                <h1 style={{ fontSize: "clamp(1.4rem,4vw,1.8rem)", fontWeight: 800, color: "#0F172A", margin: "0 0 10px" }}>
                  Enter the 6-digit code
                </h1>
                <p style={{ fontSize: 14, color: "#64748B", margin: 0, lineHeight: 1.6 }}>
                  Sent to <strong style={{ color: "#64748B" }}>{maskEmail(gateEmail)}</strong>. Check your spam folder if you don&apos;t see it.
                </p>
              </div>
              <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
                <input
                  type="text"
                  inputMode="numeric"
                  placeholder="123456"
                  maxLength={6}
                  value={otpInput}
                  onChange={e => { setOtpInput(e.target.value.replace(/\D/g, "")); setOtpError(""); }}
                  onKeyDown={e => { if (e.key === "Enter") void verifyOtp(); }}
                  autoFocus
                  style={{
                    width: "100%", padding: "14px 16px", background: "#F8FAFC",
                    border: "1px solid #CBD5E1", borderRadius: 12,
                    color: "#0F172A", fontSize: 24, fontWeight: 700, textAlign: "center" as const,
                    letterSpacing: "0.3em", fontFamily: "monospace", outline: "none",
                    boxSizing: "border-box" as const,
                  }}
                />
                {otpError && <div style={{ fontSize: 13, color: "#DC2626" }}>{otpError}</div>}
                <button
                  onClick={() => void verifyOtp()}
                  disabled={verifyingOtp || otpInput.length !== 6}
                  style={{
                    padding: "14px 24px",
                    background: (verifyingOtp || otpInput.length !== 6) ? "rgba(232,98,10,0.4)" : ACCENT,
                    border: "none", borderRadius: 12, color: "#fff", fontSize: 15, fontWeight: 700,
                    cursor: (verifyingOtp || otpInput.length !== 6) ? "not-allowed" : "pointer",
                    fontFamily: "inherit",
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
                  }}>
                  {verifyingOtp && <div style={{ width: 16, height: 16, border: "2px solid rgba(255,255,255,0.3)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />}
                  {verifyingOtp ? "Verifying…" : "Verify & Continue"}
                </button>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" as const, gap: 8 }}>
                  {resendSecs > 0 ? (
                    <span style={{ fontSize: 13, color: "#64748B" }}>Resend in {resendSecs}s</span>
                  ) : (
                    <button
                      onClick={() => void sendOtp()}
                      style={{ fontSize: 13, color: "#C2410C", background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit" }}>
                      Resend code
                    </button>
                  )}
                  <button
                    onClick={() => { setOtpSent(false); setOtpInput(""); setOtpError(""); }}
                    style={{ fontSize: 13, color: "#64748B", background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit" }}>
                    Change email
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Name collection for new accounts */}
          {needsName && (
            <div>
              <div style={{ marginBottom: 32, textAlign: "center" as const }}>
                <div style={{ fontSize: 11, color: "#C2410C", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.1em", marginBottom: 12 }}>
                  One More Step
                </div>
                <h1 style={{ fontSize: "clamp(1.4rem,4vw,1.8rem)", fontWeight: 800, color: "#0F172A", margin: "0 0 10px" }}>
                  Complete your details
                </h1>
                <p style={{ fontSize: 14, color: "#64748B", margin: 0, lineHeight: 1.6 }}>
                  We'll use this to confirm your registration.
                </p>
              </div>
              <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                  <input
                    type="text"
                    placeholder="First name"
                    value={nameFirst}
                    onChange={e => { setNameFirst(e.target.value); setOtpError(""); }}
                    style={{
                      padding: "14px 16px", background: "#F8FAFC",
                      border: "1px solid #CBD5E1", borderRadius: 12,
                      color: "#0F172A", fontSize: 15, fontFamily: "inherit", outline: "none",
                      boxSizing: "border-box" as const,
                    }}
                  />
                  <input
                    type="text"
                    placeholder="Last name"
                    value={nameLast}
                    onChange={e => { setNameLast(e.target.value); setOtpError(""); }}
                    style={{
                      padding: "14px 16px", background: "#F8FAFC",
                      border: "1px solid #CBD5E1", borderRadius: 12,
                      color: "#0F172A", fontSize: 15, fontFamily: "inherit", outline: "none",
                      boxSizing: "border-box" as const,
                    }}
                  />
                </div>
                <input
                  type="tel"
                  placeholder="Mobile number (optional)"
                  value={nameMobile}
                  onChange={e => { setNameMobile(e.target.value); setOtpError(""); }}
                  style={{
                    padding: "14px 16px", background: "#F8FAFC",
                    border: "1px solid #CBD5E1", borderRadius: 12,
                    color: "#0F172A", fontSize: 15, fontFamily: "inherit", outline: "none",
                    boxSizing: "border-box" as const, width: "100%",
                  }}
                />
                {otpError && <div style={{ fontSize: 13, color: "#DC2626" }}>{otpError}</div>}
                <button
                  onClick={() => {
                    const fn = nameFirst.trim(), ln = nameLast.trim();
                    if (!fn || !ln) { setOtpError("Please enter your first and last name"); return; }
                    void verifyOtp(`${fn} ${ln}`, nameMobile.trim() || undefined);
                  }}
                  disabled={verifyingOtp}
                  style={{
                    padding: "14px 24px", background: verifyingOtp ? "rgba(232,98,10,0.5)" : ACCENT,
                    border: "none", borderRadius: 12, color: "#fff", fontSize: 15, fontWeight: 700,
                    cursor: verifyingOtp ? "not-allowed" : "pointer", fontFamily: "inherit",
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
                  }}>
                  {verifyingOtp && <div style={{ width: 16, height: 16, border: "2px solid rgba(255,255,255,0.3)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />}
                  {verifyingOtp ? "Verifying…" : "Continue to Registration"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main content */}
      {sessionChecked && emailVerified && (
      <div style={{
        maxWidth: 640, margin: "0 auto",
        padding: `calc(var(--reg-header-h, 52px) + ${isOffline && step < 7 ? "36px + " : ""}clamp(1.5rem,5vw,2.5rem)) clamp(1rem,5vw,2rem) ${step >= 2 && step <= 6 && selectedCat ? "80px" : "clamp(1.5rem,5vw,2.5rem)"}`,
        minHeight: "100vh",
      }}>

        {step === 1 && draftToResume && config && (() => {
          const cat = config.categories.find(c => c.id === draftToResume.selectedCatId);
          return (
            <div style={{
              ...CARD_BASE,
              borderColor: "rgba(232,98,10,0.3)",
              background: "rgba(232,98,10,0.05)",
              padding: "20px 24px", marginBottom: 24,
            }}>
              <div style={{ fontSize: 11, color: "#C2410C", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.1em", marginBottom: 12 }}>
                Registration in Progress
              </div>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#0F172A", marginBottom: 4 }}>
                You have an incomplete IT Run Sprint-2 registration
              </div>
              {cat && (
                <div style={{ fontSize: 13, color: "#64748B", marginBottom: 4 }}>
                  Category: <strong style={{ color: "#0F172A" }}>{cat.name}</strong>
                </div>
              )}
              <div style={{ fontSize: 13, color: "#64748B", marginBottom: 4 }}>
                You were on: <strong style={{ color: "#0F172A" }}>{stepLabel(draftToResume.step)}</strong>
              </div>
              <div style={{ fontSize: 12, color: "#64748B", marginBottom: 20 }}>
                Last saved: {timeAgo(draftToResume.savedAt)}
              </div>
              {confirmingDiscard ? (() => {
                const runners = draftToResume.participants?.length ?? 0;
                return (
                  <div role="alertdialog" aria-label="Delete saved registration" style={{ background: "rgba(220,38,38,0.06)", border: "1px solid rgba(220,38,38,0.3)", borderRadius: 10, padding: 14 }}>
                    <div style={{ fontSize: 14, color: "#fca5a5", fontWeight: 700, marginBottom: 6 }}>
                      Delete your saved registration?
                    </div>
                    <div style={{ fontSize: 13, color: "#64748B", lineHeight: 1.5, marginBottom: 12 }}>
                      This deletes the saved details for {runners} runner{runners === 1 ? "" : "s"}. You cannot get them back.
                    </div>
                    <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                      <button
                        onClick={() => { setConfirmingDiscard(false); discardDraft(); }}
                        style={{ padding: "11px 22px", background: "#b91c1c", border: "none", borderRadius: 10, color: "#fff", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                        Yes, delete it
                      </button>
                      <button
                        onClick={() => setConfirmingDiscard(false)}
                        style={{ padding: "11px 22px", background: ACCENT, border: "none", borderRadius: 10, color: "#fff", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                        Keep my registration
                      </button>
                    </div>
                  </div>
                );
              })() : (
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  <button
                    onClick={() => applyDraft(draftToResume)}
                    style={{
                      padding: "11px 22px", background: ACCENT, border: "none",
                      borderRadius: 10, color: "#fff", fontSize: 14, fontWeight: 700,
                      cursor: "pointer", fontFamily: "inherit",
                    }}>
                    Continue Registration
                  </button>
                  <button
                    onClick={() => setConfirmingDiscard(true)}
                    style={{
                      padding: "11px 22px", background: "transparent",
                      border: "1px solid #CBD5E1",
                      borderRadius: 10, color: "#64748B", fontSize: 14,
                      cursor: "pointer", fontFamily: "inherit",
                    }}>
                    Start New Registration
                  </button>
                </div>
              )}
            </div>
          );
        })()}

        {step === 1 && emailVerified && isReturningUser && (
          <div style={{
            ...CARD_BASE,
            borderColor: "rgba(74,222,128,0.2)",
            background: "rgba(74,222,128,0.04)",
            padding: "16px 20px", marginBottom: 24,
          }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: "#16A34A", marginBottom: 4 }}>
              Welcome back{verifiedFirstName ? `, ${verifiedFirstName}` : ""}!
            </div>
            <div style={{ fontSize: 13, color: "#64748B", lineHeight: 1.5 }}>
              Signed in as <strong style={{ color: "#64748B" }}>{verifiedEmail}</strong>.{" "}
              Your details will be pre-filled.
            </div>
          </div>
        )}

        {step === 1 && (
          <>
            <EventRegistrationHeader
              event={config?.event ?? null}
              eventLogoUrl="/events/it-run-sprint-2/IT Run Sprint-2 Logo.png"
            />
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
              <IssueReportButton />
            </div>
            {categoryNotice && (
              <p role="alert" style={{ fontSize: 13, color: "#DC2626", margin: "0 0 12px", lineHeight: 1.5 }}>{categoryNotice}</p>
            )}
            <StepCounts
              config={config}
              loading={configLoading}
              counts={counts}
              locked={!!regId}
              onChange={(categoryId, n) => setCounts(prev => ({ ...prev, [categoryId]: n }))}
              onContinue={continueFromCounts}
            />
          </>
        )}

        {/* Steps 2 to 5 are inert while a save is in flight, so no button can be pressed twice */}
        <fieldset disabled={serverSave === "saving"} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        {step === 2 && selectedCat && (
          <>
            <CompactEventHeader
              step={2}
              stepLabel="Participants"
              participantName={participants[participantSubIdx]?.firstName || "Participant"}
            />
          </>
        )}

        {step === 2 && selectedCat && profileApplied && profileData && (
          <div style={{
            background: "rgba(74,222,128,0.05)",
            border: "1px solid rgba(74,222,128,0.15)",
            borderRadius: 12, padding: "12px 16px", marginBottom: 16,
            fontSize: 13, color: "#16A34A",
          }}>
            Some fields have been pre-filled from your Connected Steps account.
          </div>
        )}

        {step === 2 && selectedCat && (
          <StepParticipants
            slots={slots}
            participantSubIdx={participantSubIdx}
            setParticipantSubIdx={(idx: number) => void persistThen({ step: 2, participantSubIdx: idx }, () => setParticipantSubIdx(idx))}
            participants={participants}
            errors={pErrors}
            onChange={updateParticipant}
            submitError={submitError}
            onBack={handleParticipantBack}
            onNext={handleParticipantNext}
            validateNameField={validateNameField}
            returnToReview={returnToReview}
          />
        )}

        {step === 3 && selectedCat && (
          <>
            <CompactEventHeader
              step={3}
              stepLabel="Company Verification"
              participantName={participants[participantSubIdx]?.firstName || "Participant"}
            />
            <StepCompany
            slots={slots}
            participants={participants}
            uploading={uploading}
            onChange={updateParticipant}
            onUpload={uploadCompanyId}
            onBack={() => {
              if (returnToReview) {
                void persistThen({ step: 4 }, () => {
                  setReturnToReview(false);
                  setStep(4);
                });
              } else {
                const last = participants.length - 1;
                void persistThen({ step: 2, participantSubIdx: last }, () => {
                  setParticipantSubIdx(last);
                  setStep(2);
                });
              }
            }}
            onNext={handleCompanyNext}
            idError={companyError}
            returnToReview={returnToReview}
            />
          </>
        )}

        {step === 4 && selectedCat && (
          <>
            <CompactEventHeader step={4} stepLabel="Review" />
            <StepReview
            slots={slots}
            lines={bookingLinesNow}
            participants={participants}
            coupon={coupon}
            basePrice={basePrice}
            discount={discount}
            finalPrice={finalPrice}
            onBack={() => void persistThen({ step: 3 }, () => setStep(3))}
            onNext={() => void persistThen({ step: 5 }, () => setStep(5))}
            onEditParticipant={editParticipant}
            onEditVerification={editVerification}
            onEditCategory={editCategory}
            onEditCoupon={editCoupon}
            />
          </>
        )}

        {step === 5 && selectedCat && (
          <>
            <CompactEventHeader step={5} stepLabel="Coupon" />
            <StepCoupon
            categoryName={lineSummary}
            couponEnabled={config?.registration.coupon_enabled ?? false}
            couponCode={couponCode}
            coupon={coupon}
            couponError={couponError}
            couponLoading={couponLoading}
            basePrice={basePrice}
            discount={discount}
            finalPrice={finalPrice}
            submitting={submitting}
            submitError={submitError}
            onCodeChange={v => { setCouponCode(v); setCoupon(null); setCouponError(""); }}
            onValidate={validateCoupon}
            onClearCoupon={() => { setCoupon(null); setCouponCode(""); }}
            onBack={() => void persistThen({ step: 4 }, () => setStep(4))}
            onSubmit={submitRegistration}
            returnToReview={returnToReview}
            onSaveAndReturn={() => void persistThen({ step: 4 }, () => { setReturnToReview(false); setStep(4); })}
            />
          </>
        )}

        </fieldset>

        {step === 6 && selectedCat && (
          <>
            <CompactEventHeader step={6} stepLabel="Payment" />
            <StepPayment
            regCode={regCode}
            finalPrice={payTotal}
            submitting={submitting}
            submitError={submitError}
            onPay={initiatePayment}
            checkoutCount={payRegs ? payRegs.length : 1}
            onBackToEdit={() => { setSubmitError(""); void persistThen({ step: 4 }, () => { setReturnToReview(true); setStep(4); }); }}
            />
          </>
        )}

        {step === 7 && (
          <>
          <div style={{ display: "flex", justifyContent: "flex-end", maxWidth: 600, margin: "16px auto 0", padding: "0 20px" }}>
            <IssueReportButton />
          </div>
          <EventSuccessScreen
            registrationCode={payRegs && payRegs.length > 1 ? payRegs.map(r => r.code).join(" · ") : regCode}
            dashboardUrl={dashboardUrl || undefined}
            category={lineSummary || "The IT Run Sprint-2"}
            participants={participants.map(p => `${p.firstName} ${p.lastName}`.trim())}
            finalPrice={payTotal}
          />
          </>
        )}
      </div>
      )}

      {/* Sticky price bar */}
      {step >= 2 && step <= 6 && selectedCat && (
        <PriceBar
          categoryName={lineSummary}
          color={selectedCat?.color ?? ACCENT}
          finalPrice={finalPrice}
          couponApplied={!!coupon}
          step={step}
          participantSubIdx={participantSubIdx}
          participantCount={participants.length}
        />
      )}

      <style>{`
        @keyframes popIn {
          0%   { transform: scale(0.5); opacity: 0; }
          80%  { transform: scale(1.08); }
          100% { transform: scale(1);   opacity: 1; }
        }
        @keyframes spin { to { transform: rotate(360deg); } }
        * { box-sizing: border-box; }
        input::placeholder, textarea::placeholder { color: #94A3B8; opacity: 1; }
        input:focus, select:focus, textarea:focus {
          border-color: rgba(232,98,10,0.6) !important;
          background: rgba(232,98,10,0.04) !important;
        }
        button:focus-visible { outline: 2px solid ${ACCENT}; outline-offset: 2px; }
        select option { background: #FFFFFF; color: #0F172A; }
      `}</style>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Default export — wrapped in Suspense for useSearchParams
// ─────────────────────────────────────────────────────────────────────────────

export default function RegisterPage() {
  return (
    <Suspense fallback={<div style={{ minHeight: "100vh", background: BG }} />}>
      <RegisterPageContent />
    </Suspense>
  );
}
