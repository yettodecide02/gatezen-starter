const ROLE_TO_ENUM = {
  society_secretary: "SOCIETY_SECRETARY",
  committee_member: "COMMITTEE_MEMBER",
  builder: "BUILDER",
  security_agency: "SECURITY_AGENCY",
  other: "OTHER",
};

const ENUM_TO_ROLE = Object.fromEntries(
  Object.entries(ROLE_TO_ENUM).map(([key, value]) => [value, key]),
);

const STATUS_TO_ENUM = {
  new: "NEW",
  contacted: "CONTACTED",
  qualified: "QUALIFIED",
  lost: "LOST",
  won: "WON",
};

const ENUM_TO_STATUS = Object.fromEntries(
  Object.entries(STATUS_TO_ENUM).map(([key, value]) => [value, key]),
);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeOptionalString(value, maxLength) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: "must be a string" };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > maxLength) {
    return { ok: false, error: `must be at most ${maxLength} characters` };
  }
  return { ok: true, value: trimmed };
}

export function validateCreateLead(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid request payload" };
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return { ok: false, error: "Name is required" };
  if (name.length > 120) {
    return { ok: false, error: "Name must be at most 120 characters" };
  }

  const phone = typeof body.phone === "string" ? body.phone.trim() : "";
  if (phone.length < 5) {
    return { ok: false, error: "Phone number is required" };
  }
  if (phone.length > 30) {
    return { ok: false, error: "Phone number must be at most 30 characters" };
  }

  const emailCheck = normalizeOptionalString(body.email, 254);
  if (!emailCheck.ok) {
    return { ok: false, error: `Email ${emailCheck.error}` };
  }
  if (emailCheck.value && !EMAIL_PATTERN.test(emailCheck.value)) {
    return { ok: false, error: "Please enter a valid email address" };
  }

  let role = "OTHER";
  if (body.role !== undefined && body.role !== null && body.role !== "") {
    if (typeof body.role !== "string") {
      return { ok: false, error: "Invalid role" };
    }
    const normalizedRole = body.role.trim().toLowerCase();
    const mapped = ROLE_TO_ENUM[normalizedRole];
    if (!mapped) {
      return { ok: false, error: "Invalid role" };
    }
    role = mapped;
  }

  const societyCheck = normalizeOptionalString(body.societyName, 200);
  if (!societyCheck.ok) {
    return { ok: false, error: `Society name ${societyCheck.error}` };
  }

  const cityCheck = normalizeOptionalString(body.city, 100);
  if (!cityCheck.ok) {
    return { ok: false, error: `City ${cityCheck.error}` };
  }

  const messageCheck = normalizeOptionalString(body.message, 2000);
  if (!messageCheck.ok) {
    return { ok: false, error: `Message ${messageCheck.error}` };
  }

  return {
    ok: true,
    data: {
      name,
      phone,
      email: emailCheck.value,
      role,
      societyName: societyCheck.value,
      city: cityCheck.value,
      message: messageCheck.value,
      source: "website",
      status: "NEW",
    },
  };
}

export function validateLeadStatus(status) {
  if (typeof status !== "string") {
    return { ok: false, error: "Status is required" };
  }
  const mapped = STATUS_TO_ENUM[status.trim().toLowerCase()];
  if (!mapped) {
    return { ok: false, error: "Invalid lead status" };
  }
  return { ok: true, value: mapped };
}

export function formatLeadResponse(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email ?? undefined,
    phone: row.phone,
    role: ENUM_TO_ROLE[row.role] ?? "other",
    societyName: row.societyName ?? undefined,
    city: row.city ?? undefined,
    message: row.message ?? undefined,
    source: row.source,
    status: ENUM_TO_STATUS[row.status] ?? "new",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
