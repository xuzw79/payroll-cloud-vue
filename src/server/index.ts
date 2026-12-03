import { pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { AppUser, Bonus, Employee, Payroll, PermissionMenu, Prisma, SesBillingType, SesMemberSource, UserRole } from "@prisma/client";
import { Hono } from "hono";
import type { Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";
import { cookieName, createSession, requireAuth, type SessionUser } from "./auth.js";
import { writeAuditLog } from "./auditLog.js";
import { deletedFilterFromQuery } from "./deletedFilter.js";
import { prisma } from "./db.js";
import { expenseAccountTitle, expenseRowsToSave } from "./expenseAccounts.js";
import { sendPayslipMail } from "./mailer.js";
import { createBonusPdf } from "./bonusPdf.js";
import {
  documentNumberPeriodKey,
  formatDocumentNumber,
  normalizeDocumentNumberSettings,
  type DocumentNumberSettings
} from "./documentNumber.js";
import { createInvoicePdf } from "./invoicePdf.js";
import { invoiceFileName, timeAdjustmentDescription } from "./invoiceFormat.js";
import {
  contractDocumentFileName,
  contractPartnerName,
  purchaseOrderFileName
} from "./contractDocumentFormat.js";
import { createBusinessContractPdf, createPurchaseOrderPdf } from "./contractDocumentPdf.js";
import { buildMonthlyChecklist, individualRevenueExpenseCheckKey } from "./monthlyChecklist.js";
import { createPayslipPdf } from "./pdf.js";
import { calculateBonus, calculatePayroll } from "./payroll.js";
import { buildPersonalProfit, resolveInvoicePerson, type ProfitEntry } from "./personalProfit.js";
import { statementRange, statementCsv } from "./statementExport.js";
import {
  isPayrollLockedPeriod,
  normalizePayrollPeriodSettings,
  payrollLockMessage,
  type PayrollPeriodSettings
} from "./payrollPeriod.js";
import { filterActivePartnerCostsForOwnPeriod, planPartnerCostPeriodDelete } from "./partnerCostRules.js";
import { filterActiveMembersForPeriod, memberActiveInPeriod } from "./sesPeriod.js";

const app = new Hono();
const api = new Hono();

const roleRank: Record<UserRole, number> = {
  EMPLOYEE: 0,
  VIEWER: 1,
  ACCOUNTING: 2,
  ADMIN: 3
};

const permissionMenus: PermissionMenu[] = [
  "PAYROLL",
  "PAYROLL_EMPLOYEES",
  "PAYROLL_INPUT",
  "BONUS_INPUT",
  "RATES",
  "TAX_IMPORT",
  "PAYSLIP",
  "BONUS_SLIP",
  "SES",
  "SES_CUSTOMERS",
  "SES_PROJECTS",
  "SES_INVOICES",
  "SES_PARTNER_COSTS",
  "SES_REVENUE",
  "SES_EXPENSES",
  "SES_MASTERS",
  "SES_PROFIT",
  "USERS",
  "PERMISSIONS",
  "AUDIT_LOGS",
  "MONTHLY_CHECK"
];

const payrollMenus = new Set<PermissionMenu>(["PAYROLL", "PAYROLL_EMPLOYEES", "PAYROLL_INPUT", "BONUS_INPUT", "RATES", "TAX_IMPORT", "PAYSLIP", "BONUS_SLIP"]);
const sesMenus = new Set<PermissionMenu>(["SES", "SES_CUSTOMERS", "SES_PROJECTS", "SES_INVOICES", "SES_PARTNER_COSTS", "SES_REVENUE", "SES_EXPENSES", "SES_MASTERS", "SES_PROFIT"]);

function defaultRolePermission(role: UserRole, menu: PermissionMenu) {
  if (role === "ADMIN") return { role, menu, canShow: true, canView: true, canEdit: true, canViewAll: true };
  if (menu === "AUDIT_LOGS") return { role, menu, canShow: role === "ACCOUNTING", canView: role === "ACCOUNTING", canEdit: false, canViewAll: role === "ACCOUNTING" };
  if (menu === "MONTHLY_CHECK") return { role, menu, canShow: role === "ACCOUNTING" || role === "VIEWER", canView: role === "ACCOUNTING" || role === "VIEWER", canEdit: role === "ACCOUNTING", canViewAll: role === "ACCOUNTING" || role === "VIEWER" };
  if (menu === "USERS" || menu === "PERMISSIONS") return { role, menu, canShow: false, canView: false, canEdit: false, canViewAll: false };
  if (role === "ACCOUNTING") return { role, menu, canShow: true, canView: true, canEdit: true, canViewAll: true };
  if (role === "VIEWER") return { role, menu, canShow: true, canView: true, canEdit: false, canViewAll: true };
  const canUse = payrollMenus.has(menu);
  return { role, menu, canShow: canUse, canView: canUse, canEdit: false, canViewAll: false };
}

async function rolePermissions(role: UserRole) {
  const saved = await prisma.rolePermission.findMany({ where: { role } });
  const savedByMenu = new Map(saved.map((permission) => [permission.menu, permission]));
  return permissionMenus.map((menu) => ({ ...defaultRolePermission(role, menu), ...savedByMenu.get(menu) }));
}

async function menuPermission(c: Context, menu: PermissionMenu) {
  const user = currentUser(c);
  const permissions = await effectiveUserPermissions(user.id, user.role);
  return permissions.find((permission) => permission.menu === menu) || defaultRolePermission(user.role, menu);
}

async function permissionRolePermissions(permissionRoleId: string, baseRole: UserRole) {
  const saved = await prisma.rolePermission.findMany({ where: { permissionRoleId } });
  const savedByMenu = new Map(saved.map((permission) => [permission.menu, permission]));
  return permissionMenus.map((menu) => ({ ...defaultRolePermission(baseRole, menu), ...savedByMenu.get(menu), role: baseRole }));
}

async function effectiveUserPermissions(userId: string, role: UserRole) {
  const appUser = await prisma.appUser.findUnique({
    where: { id: userId },
    include: { permissionRole: true }
  });
  const base = appUser?.permissionRoleId && appUser.permissionRole
    ? await permissionRolePermissions(appUser.permissionRoleId, appUser.permissionRole.baseRole)
    : await rolePermissions(role);
  const overrides = await prisma.userPermission.findMany({ where: { userId } });
  const overrideByMenu = new Map(overrides.map((permission) => [permission.menu, permission]));
  return base.map((permission) => ({ ...permission, ...overrideByMenu.get(permission.menu), role }));
}

function hashPassword(password: string) {
  const salt = randomBytes(16).toString("base64url");
  const hash = pbkdf2Sync(password, salt, 120000, 32, "sha256").toString("base64url");
  return `${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const actual = pbkdf2Sync(password, salt, 120000, 32, "sha256");
  const expected = Buffer.from(hash, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function publicUser(user: AppUser & { employee?: Employee | null }) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    permissionRoleId: user.permissionRoleId,
    employeeId: user.employeeId,
    isActive: user.isActive,
    employee: user.employee ? {
      id: user.employee.id,
      employeeNo: user.employee.employeeNo,
      name: user.employee.name
    } : null
  };
}

async function publicUserWithPermissions(user: AppUser & { employee?: Employee | null }) {
  return {
    ...publicUser(user),
    permissions: await effectiveUserPermissions(user.id, user.role)
  };
}

async function ensureBootstrapAdmin() {
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) return null;

  const existing = await prisma.appUser.findUnique({ where: { email: adminEmail } });
  if (existing) return existing;

  return prisma.appUser.create({
    data: {
      email: adminEmail,
      name: "Administrator",
      role: "ADMIN",
      passwordHash: hashPassword(adminPassword)
    }
  });
}

function currentUser(c: Context) {
  return c.get("user") as SessionUser;
}

function hasRole(user: SessionUser, role: UserRole) {
  return roleRank[user.role] >= roleRank[role];
}

function requireRole(c: Context, role: UserRole) {
  const user = currentUser(c);
  if (!hasRole(user, role)) {
    return c.json({ message: "権限がありません" }, 403);
  }
  return null;
}

async function readableEmployeeId(c: Context, menus: PermissionMenu | PermissionMenu[], requestedEmployeeId?: string | null) {
  const user = currentUser(c);
  const targets = Array.isArray(menus) ? menus : [menus];
  const permissions = await Promise.all(targets.map((menu) => menuPermission(c, menu)));
  const readable = permissions.filter((permission) => permission.canView);
  if (!readable.length) return "__none__";
  if (readable.some((permission) => permission.canViewAll)) return requestedEmployeeId || undefined;
  return user.employeeId || "__none__";
}

async function canAccessEmployee(c: Context, menu: PermissionMenu, employeeId: string) {
  const user = currentUser(c);
  const permission = await menuPermission(c, menu);
  return permission.canView && (permission.canViewAll || user.employeeId === employeeId);
}

async function canEditEmployeeData(c: Context, menu: PermissionMenu, employeeId: string) {
  const user = currentUser(c);
  const permission = await menuPermission(c, menu);
  return permission.canEdit && (permission.canViewAll || user.employeeId === employeeId);
}

async function requireMenu(c: Context, menu: PermissionMenu, action: "view" | "edit") {
  const permission = await menuPermission(c, menu);
  if ((action === "view" && !permission.canView) || (action === "edit" && !permission.canEdit)) {
    return c.json({ message: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093" }, 403);
  }
  return null;
}

async function requireAnyMenu(c: Context, menus: PermissionMenu[], action: "view" | "edit") {
  const permissions = await Promise.all(menus.map((menu) => menuPermission(c, menu)));
  const allowed = permissions.some((permission) => action === "view" ? permission.canView : permission.canEdit);
  return allowed ? null : c.json({ message: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093" }, 403);
}

function periodToFiscalYear(period: string) {
  const [year, month] = period.split("-").map(Number);
  return month >= 4 ? year : year - 1;
}

function fiscalYearFromDateByClosingMonth(date: Date, closingMonth: number) {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit"
  }).formatToParts(date);
  const year = Number(parts.find((part) => part.type === "year")?.value || date.getFullYear());
  const month = Number(parts.find((part) => part.type === "month")?.value || date.getMonth() + 1);
  return month > closingMonth ? year : year - 1;
}

function fiscalPeriodRange(fiscalYear: number, closingMonth: number) {
  const startMonth = closingMonth === 12 ? 1 : closingMonth + 1;
  const startYear = closingMonth === 12 ? fiscalYear : fiscalYear;
  const endYear = closingMonth === 12 ? fiscalYear : fiscalYear + 1;
  const startPeriod = `${startYear}-${String(startMonth).padStart(2, "0")}`;
  const endPeriod = `${endYear}-${String(closingMonth).padStart(2, "0")}`;
  return { startPeriod, endPeriod };
}

function monthPeriods(startPeriod: string, endPeriod: string) {
  const [startYear, startMonth] = startPeriod.split("-").map(Number);
  const [endYear, endMonth] = endPeriod.split("-").map(Number);
  const periods: string[] = [];
  let year = startYear;
  let month = startMonth;
  while (year < endYear || (year === endYear && month <= endMonth)) {
    periods.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return periods;
}

function contractActiveInPeriod(contract: { startDate?: string | null; endDate?: string | null }, period: string) {
  const startPeriod = contract.startDate?.slice(0, 7);
  const endPeriod = contract.endDate?.slice(0, 7);
  return (!startPeriod || startPeriod <= period) && (!endPeriod || endPeriod >= period);
}

function normalizeClosingMonth(value: unknown) {
  const month = numberOrDefault(value, 3);
  return month >= 1 && month <= 12 ? Math.trunc(month) : 3;
}

function isPeriod(value: string) {
  return /^\d{4}-\d{2}$/.test(value);
}

async function getRatesForPeriod(period: string) {
  const fiscalYear = periodToFiscalYear(period);
  const fiscalRate = await prisma.fiscalRate.findUnique({ where: { fiscalYear } });
  if (fiscalRate) return { fiscalYear, rates: fiscalRate };

  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: fiscalYear }
  });
  return { fiscalYear, rates: settings };
}

function parseCsv(text: string) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map((header) => header.trim());
  return lines.slice(1).map((line) => {
    const values = line.split(",").map((value) => value.trim());
    return Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""]));
  });
}

function numberOrDefault(value: unknown, defaultValue: number) {
  if (value === undefined || value === null || value === "") return defaultValue;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function nullableText(value: unknown) {
  const text = String(value ?? "").trim();
  return text || null;
}

function nullableInt(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function nullableDecimal(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function booleanOrFalse(value: unknown) {
  return value === true || value === "true";
}

function booleanOrDefault(value: unknown, defaultValue: boolean) {
  if (value === undefined || value === null || value === "") return defaultValue;
  return value === true || value === "true";
}

function dayOrDefault(value: unknown, defaultValue: number) {
  const parsed = numberOrDefault(value, defaultValue);
  return Math.min(31, Math.max(1, Math.trunc(parsed)));
}

function payrollPeriodDataFromBody(body: Record<string, unknown>) {
  const settings = normalizePayrollPeriodSettings({
    payrollPeriodType: typeof body.payrollPeriodType === "string" ? body.payrollPeriodType : undefined,
    payrollPayDay: numberOrDefault(body.payrollPayDay, 25),
    payrollClosingDay: numberOrDefault(body.payrollClosingDay, 31),
    payrollInitialSwitchDay: numberOrDefault(body.payrollInitialSwitchDay, 25),
    payrollLockDay: numberOrDefault(body.payrollLockDay, 28),
    payrollLockEnabled: booleanOrDefault(body.payrollLockEnabled, true),
    payrollForceUpdateEnabled: booleanOrDefault(body.payrollForceUpdateEnabled, true),
    payrollLockTarget: typeof body.payrollLockTarget === "string" ? body.payrollLockTarget : undefined
  });
  return {
    payrollPeriodType: settings.payrollPeriodType,
    payrollPayDay: dayOrDefault(settings.payrollPayDay, 25),
    payrollClosingDay: dayOrDefault(settings.payrollClosingDay, 31),
    payrollInitialSwitchDay: dayOrDefault(settings.payrollInitialSwitchDay, 25),
    payrollLockDay: dayOrDefault(settings.payrollLockDay, 28),
    payrollLockEnabled: settings.payrollLockEnabled,
    payrollForceUpdateEnabled: settings.payrollForceUpdateEnabled,
    payrollLockTarget: settings.payrollLockTarget
  };
}

function documentNumberDataFromBody(body: Record<string, unknown>) {
  const settings = normalizeDocumentNumberSettings({
    invoiceNoPattern: nullableText(body.invoiceNoPattern),
    contractNoPattern: nullableText(body.contractNoPattern),
    purchaseOrderNoPattern: nullableText(body.purchaseOrderNoPattern),
    documentNumberResetType: nullableText(body.documentNumberResetType),
    documentNumberSeqDigits: numberOrDefault(body.documentNumberSeqDigits, 3)
  });
  return settings;
}

function payrollEmployeeReadMenus(value: string | undefined) {
  const menu = value as PermissionMenu | undefined;
  return menu && ["PAYROLL_EMPLOYEES", "PAYROLL_INPUT", "BONUS_INPUT", "PAYSLIP", "BONUS_SLIP"].includes(menu)
    ? [menu]
    : ["PAYROLL_EMPLOYEES", "PAYROLL_INPUT", "BONUS_INPUT", "PAYSLIP", "BONUS_SLIP"] as PermissionMenu[];
}

function payrollReadMenu(value: string | undefined): PermissionMenu {
  return value === "PAYSLIP" ? "PAYSLIP" : "PAYROLL_INPUT";
}

function bonusReadMenu(value: string | undefined): PermissionMenu {
  return value === "BONUS_SLIP" ? "BONUS_SLIP" : "BONUS_INPUT";
}

function normalizeBonusSchedules(value: unknown) {
  const source = Array.isArray(value) ? value : [];
  return source.slice(0, 3).map((item) => ({
    month: nullableInt((item as { month?: unknown }).month),
    amount: Math.max(0, Math.round(numberOrDefault((item as { amount?: unknown }).amount, 0)))
  }));
}

function safeFilePart(value: string) {
  return value.replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, "_");
}

function periodForFile(value: string) {
  return value.replace("-", "");
}

function todayIso() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
}

function endOfMonthIso(period: string) {
  const [year, month] = period.split("-").map(Number);
  if (!year || !month) return "";
  return new Date(year, month, 0).toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
}

function addDaysIso(dateValue: string, days: number) {
  const date = new Date(`${dateValue}T00:00:00+09:00`);
  date.setDate(date.getDate() + days);
  return date.toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
}

function tokyoDateParts() {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  return {
    year: value("year"),
    month: value("month"),
    day: value("day")
  };
}

async function getCompanySettings() {
  return prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: new Date().getFullYear() }
  });
}

async function payrollLockResult(period: string, target: "PAYROLL" | "BONUS") {
  const settings = await getCompanySettings();
  const periodSettings = settings as PayrollPeriodSettings;
  return {
    locked: isPayrollLockedPeriod(period, tokyoDateParts(), periodSettings, target),
    message: payrollLockMessage(period, periodSettings, target),
    forceUpdateEnabled: normalizePayrollPeriodSettings(periodSettings).payrollForceUpdateEnabled
  };
}

function attachmentDisposition(fileName: string, fallbackFileName: string) {
  return `attachment; filename="${fallbackFileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

async function findIncomeTaxAmount(input: { fiscalYear: number; dependentCount: number; taxableIncome: number }) {
  const hasFiscalYearTable = await prisma.incomeTaxBracket.count({
    where: { fiscalYear: input.fiscalYear }
  });
  const bracket = await prisma.incomeTaxBracket.findFirst({
    where: {
      fiscalYear: input.fiscalYear,
      dependentCount: input.dependentCount,
      minTaxable: { lte: input.taxableIncome },
      OR: [{ maxTaxable: null }, { maxTaxable: { gte: input.taxableIncome } }]
    },
    orderBy: { minTaxable: "desc" }
  });
  return { taxAmount: bracket?.taxAmount, hasFiscalYearTable: hasFiscalYearTable > 0 };
}

function toPayslipPdfInput(payroll: Payroll & { employee: Employee }) {
  return {
    period: payroll.period,
    employeeNo: payroll.employee.employeeNo,
    employeeName: payroll.employee.name,
    position: payroll.employee.position,
    payType: payroll.employee.payType,
    regularPay: payroll.regularPay,
    overtimePay: payroll.overtimePay,
    fixedOvertimeAllowance: payroll.fixedOvertimeAllowance,
    allowance: payroll.allowance,
    grossPay: payroll.grossPay,
    taxableIncome: payroll.taxableIncome,
    incomeTax: payroll.incomeTax,
    healthInsurance: payroll.healthInsurance,
    pensionInsurance: payroll.pensionInsurance,
    childCareSupport: payroll.childCareSupport,
    socialInsurance: payroll.socialInsurance,
    employmentInsurance: payroll.employmentInsurance,
    residentTax: payroll.residentTax,
    dormitoryFee: payroll.dormitoryFee,
    fixedDeductionLabel: payroll.fixedDeductionLabel,
    fixedDeduction: payroll.fixedDeduction,
    totalDeduction: payroll.totalDeduction,
    netPay: payroll.netPay
  };
}

function toBonusPdfInput(bonus: Bonus & { employee: Employee }) {
  return {
    period: bonus.period,
    employeeNo: bonus.employee.employeeNo,
    employeeName: bonus.employee.name,
    bonusAmount: bonus.bonusAmount,
    taxableIncome: bonus.taxableIncome,
    incomeTax: bonus.incomeTax,
    healthInsurance: bonus.healthInsurance,
    pensionInsurance: bonus.pensionInsurance,
    childCareSupport: bonus.childCareSupport,
    socialInsurance: bonus.socialInsurance,
    employmentInsurance: bonus.employmentInsurance,
    totalDeduction: bonus.totalDeduction,
    netPay: bonus.netPay
  };
}

api.post("/login", async (c) => {
  const body = await c.req.json<{ email?: string; password?: string }>();
  await ensureBootstrapAdmin();

  const user = await prisma.appUser.findFirst({
    where: { email: String(body.email || ""), isActive: true }
  });
  if (!user || !verifyPassword(String(body.password || ""), user.passwordHash)) {
    return c.json({ message: "Invalid email or password" }, 401);
  }

  setCookie(c, cookieName, createSession({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    employeeId: user.employeeId
  }), {
    httpOnly: true,
    sameSite: "Lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 12
  });
  return c.json(await publicUserWithPermissions(user));
});

api.get("/public-settings", async (c) => {
  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: new Date().getFullYear() }
  });
  return c.json({ systemName: settings.systemName || "給与管理クラウド" });
});

api.post("/logout", (c) => {
  deleteCookie(c, cookieName, { path: "/" });
  return c.json({ ok: true });
});

api.use("*", requireAuth);

api.get("/me", async (c) => {
  const user = currentUser(c);
  return c.json({
    ...user,
    permissions: await effectiveUserPermissions(user.id, user.role)
  });
});

api.get("/users", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const users = await prisma.appUser.findMany({
    include: { employee: true },
    orderBy: [{ role: "asc" }, { email: "asc" }]
  });
  return c.json(users.map(publicUser));
});

api.post("/users", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const body = await c.req.json();
  const password = String(body.password || "");
  if (password.length < 8) {
    return c.json({ message: "パスワードは8文字以上にしてください" }, 400);
  }

  const role = ["ADMIN", "ACCOUNTING", "VIEWER", "EMPLOYEE"].includes(String(body.role))
    ? String(body.role) as UserRole
    : "VIEWER";
  const user = await prisma.appUser.create({
    data: {
      email: String(body.email),
      name: String(body.name || body.email),
      role,
      permissionRoleId: nullableText(body.permissionRoleId),
      employeeId: role === "EMPLOYEE" ? body.employeeId || null : body.employeeId || null,
      passwordHash: hashPassword(password),
      isActive: body.isActive !== false
    },
    include: { employee: true }
  });
  return c.json(publicUser(user), 201);
});

api.put("/users/:id", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const body = await c.req.json();
  const role = ["ADMIN", "ACCOUNTING", "VIEWER", "EMPLOYEE"].includes(String(body.role))
    ? String(body.role) as UserRole
    : "VIEWER";
  const password = String(body.password || "");
  const user = await prisma.appUser.update({
    where: { id: c.req.param("id") },
    data: {
      email: String(body.email),
      name: String(body.name || body.email),
      role,
      permissionRoleId: nullableText(body.permissionRoleId),
      employeeId: body.employeeId || null,
      isActive: body.isActive !== false,
      ...(password ? { passwordHash: hashPassword(password) } : {})
    },
    include: { employee: true }
  });
  return c.json(publicUser(user));
});

api.delete("/users/:id", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;
  if (c.req.param("id") === currentUser(c).id) {
    return c.json({ message: "自分自身は停止できません" }, 400);
  }

  const user = await prisma.appUser.update({
    where: { id: c.req.param("id") },
    data: { isActive: false },
    include: { employee: true }
  });
  return c.json(publicUser(user));
});

api.get("/permission-roles", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const roles = await prisma.permissionRole.findMany({
    where: { isActive: true },
    include: { permissions: true },
    orderBy: [{ code: "asc" }]
  });
  return c.json(roles);
});

api.post("/permission-roles", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const body = await c.req.json();
  const code = String(body.code || "").trim();
  const name = String(body.name || "").trim();
  if (!code || !name) return c.json({ message: "\u30ed\u30fc\u30eb\u30b3\u30fc\u30c9\u3068\u30ed\u30fc\u30eb\u540d\u3092\u5165\u529b\u3057\u3066\u304f\u3060\u3055\u3044" }, 400);
  const baseRole = ["ADMIN", "ACCOUNTING", "VIEWER", "EMPLOYEE"].includes(String(body.baseRole))
    ? String(body.baseRole) as UserRole
    : "VIEWER";

  const role = await prisma.permissionRole.create({
    data: { code, name, baseRole, isActive: body.isActive !== false },
    include: { permissions: true }
  });
  return c.json(role, 201);
});

api.put("/permission-roles/:id", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const body = await c.req.json();
  const code = String(body.code || "").trim();
  const name = String(body.name || "").trim();
  if (!code || !name) return c.json({ message: "\u30ed\u30fc\u30eb\u30b3\u30fc\u30c9\u3068\u30ed\u30fc\u30eb\u540d\u3092\u5165\u529b\u3057\u3066\u304f\u3060\u3055\u3044" }, 400);
  const baseRole = ["ADMIN", "ACCOUNTING", "VIEWER", "EMPLOYEE"].includes(String(body.baseRole))
    ? String(body.baseRole) as UserRole
    : "VIEWER";

  const role = await prisma.permissionRole.update({
    where: { id: c.req.param("id") },
    data: { code, name, baseRole, isActive: body.isActive !== false },
    include: { permissions: true }
  });
  return c.json(role);
});

api.delete("/permission-roles/:id", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const role = await prisma.permissionRole.update({
    where: { id: c.req.param("id") },
    data: { isActive: false },
    include: { permissions: true }
  });
  return c.json(role);
});

api.get("/role-permissions", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const permissionRoleId = nullableText(c.req.query("permissionRoleId"));
  if (permissionRoleId) {
    const role = await prisma.permissionRole.findUniqueOrThrow({ where: { id: permissionRoleId } });
    return c.json(await permissionRolePermissions(role.id, role.baseRole));
  }

  const roles: UserRole[] = ["ADMIN", "ACCOUNTING", "VIEWER", "EMPLOYEE"];
  const permissions = (await Promise.all(roles.map(rolePermissions))).flat();
  return c.json(permissions);
});

api.put("/role-permissions", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const body = await c.req.json<{ permissionRoleId?: string; permissions?: Array<Record<string, unknown>> }>();
  const permissionRoleId = nullableText(body.permissionRoleId);
  const selectedRole = permissionRoleId
    ? await prisma.permissionRole.findUnique({ where: { id: permissionRoleId } })
    : null;
  const permissions = Array.isArray(body.permissions) ? body.permissions : [];
  const data = permissions
    .map((permission) => {
      const role = String(permission.role) as UserRole;
      const menu = String(permission.menu) as PermissionMenu;
      if (!permissionRoleId && !["ADMIN", "ACCOUNTING", "VIEWER", "EMPLOYEE"].includes(role)) return null;
      if (!permissionMenus.includes(menu)) return null;
      return {
        role: permissionRoleId ? null : role,
        permissionRoleId,
        menu,
        canShow: permission.canShow === true,
        canView: permission.canView === true,
        canEdit: permission.canEdit === true,
        canViewAll: permission.canViewAll === true
      };
    })
    .filter((permission): permission is { role: UserRole | null; permissionRoleId: string | null; menu: PermissionMenu; canShow: boolean; canView: boolean; canEdit: boolean; canViewAll: boolean } => !!permission);

  await prisma.$transaction(data.map((permission) => prisma.rolePermission.upsert({
    where: permission.permissionRoleId
      ? { permissionRoleId_menu: { permissionRoleId: permission.permissionRoleId, menu: permission.menu } }
      : { role_menu: { role: permission.role as UserRole, menu: permission.menu } },
    update: permission,
    create: permission
  })));
  if (selectedRole) return c.json(await permissionRolePermissions(selectedRole.id, selectedRole.baseRole));
  return c.json((await Promise.all((["ADMIN", "ACCOUNTING", "VIEWER", "EMPLOYEE"] as UserRole[]).map(rolePermissions))).flat());
});

api.get("/users/:id/permissions", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const user = await prisma.appUser.findUniqueOrThrow({ where: { id: c.req.param("id") } });
  return c.json(await effectiveUserPermissions(user.id, user.role));
});

api.put("/users/:id/permissions", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const user = await prisma.appUser.findUniqueOrThrow({ where: { id: c.req.param("id") } });
  const body = await c.req.json<{ permissions?: Array<Record<string, unknown>> }>();
  const permissions = Array.isArray(body.permissions) ? body.permissions : [];
  const data = permissions
    .map((permission) => {
      const menu = String(permission.menu) as PermissionMenu;
      if (!permissionMenus.includes(menu)) return null;
      return {
        userId: user.id,
        menu,
        canShow: permission.canShow === true,
        canView: permission.canView === true,
        canEdit: permission.canEdit === true,
        canViewAll: permission.canViewAll === true
      };
    })
    .filter((permission): permission is { userId: string; menu: PermissionMenu; canShow: boolean; canView: boolean; canEdit: boolean; canViewAll: boolean } => !!permission);

  await prisma.$transaction(data.map((permission) => prisma.userPermission.upsert({
    where: { userId_menu: { userId: permission.userId, menu: permission.menu } },
    update: permission,
    create: permission
  })));
  return c.json(await effectiveUserPermissions(user.id, user.role));
});

api.get("/audit-logs", async (c) => {
  const permissionDenied = await requireMenu(c, "AUDIT_LOGS", "view");
  if (permissionDenied) return permissionDenied;

  const targetType = c.req.query("targetType") || "";
  const action = c.req.query("action") || "";
  const actor = c.req.query("actor") || "";
  const q = c.req.query("q") || "";
  const from = c.req.query("from") || "";
  const to = c.req.query("to") || "";
  const where: Prisma.AuditLogWhereInput = {};
  if (["EMPLOYEE", "PAYROLL", "BONUS", "INVOICE", "EXPENSE", "PARTNER_COST"].includes(targetType)) {
    where.targetType = targetType as Prisma.EnumAuditTargetTypeFilter["equals"];
  }
  if (["CREATE", "UPDATE", "DELETE", "RESTORE"].includes(action)) {
    where.action = action as Prisma.EnumAuditActionFilter["equals"];
  }
  if (from || to) {
    where.createdAt = {
      gte: from ? new Date(`${from}T00:00:00+09:00`) : undefined,
      lte: to ? new Date(`${to}T23:59:59+09:00`) : undefined
    };
  }
  const andWhere: Prisma.AuditLogWhereInput[] = [];
  if (actor) {
    andWhere.push({
      OR: [
        { actorName: { contains: actor, mode: "insensitive" } },
        { actorEmail: { contains: actor, mode: "insensitive" } }
      ]
    });
  }
  if (q) {
    andWhere.push({
      OR: [
        { summary: { contains: q, mode: "insensitive" } },
        { targetLabel: { contains: q, mode: "insensitive" } },
        { targetId: { contains: q, mode: "insensitive" } }
      ]
    });
  }
  if (andWhere.length) where.AND = andWhere;

  const logs = await prisma.auditLog.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 300
  });
  return c.json(logs);
});

api.get("/monthly-checklist", async (c) => {
  const permissionDenied = await requireMenu(c, "MONTHLY_CHECK", "view");
  if (permissionDenied) return permissionDenied;

  const period = c.req.query("period") || previousYearMonthServer();
  if (!isPeriod(period)) return c.json({ message: "\u5bfe\u8c61\u6708\u3092\u6307\u5b9a\u3057\u3066\u304f\u3060\u3055\u3044" }, 400);
  const periodStart = `${period}-01`;
  const periodEnd = `${period}-31`;
  const activeContractWhere = {
    isActive: true,
    OR: [{ startDate: null }, { startDate: { lte: periodEnd } }],
    AND: [{ OR: [{ endDate: null }, { endDate: { gte: periodStart } }] }]
  } satisfies Prisma.SesContractWhereInput;

  const [
    employees,
    payrolls,
    bonuses,
    salesContracts,
    purchaseContracts,
    invoices,
    partnerCosts,
    confirmations,
    revenues,
    expenses
  ] = await Promise.all([
    prisma.employee.findMany({
      where: { isActive: true },
      orderBy: [{ employeeNo: "asc" }]
    }),
    prisma.payroll.findMany({
      where: { isDeleted: false, period },
      select: { employeeId: true }
    }),
    prisma.bonus.findMany({
      where: { isDeleted: false, period },
      select: { employeeId: true }
    }),
    prisma.sesContract.findMany({
      where: { ...activeContractWhere, contractType: "SALES" },
      include: {
        customer: true,
        members: { include: { employee: true, externalMember: { include: { customer: true } } }, orderBy: { createdAt: "asc" } }
      },
      orderBy: [{ updatedAt: "desc" }]
    }),
    prisma.sesContract.findMany({
      where: { ...activeContractWhere, contractType: "PURCHASE" },
      include: {
        customer: true,
        members: { include: { employee: true, externalMember: { include: { customer: true } } }, orderBy: { createdAt: "asc" } }
      },
      orderBy: [{ updatedAt: "desc" }]
    }),
    prisma.sesInvoice.findMany({
      where: { isActive: true, period },
      include: { customer: true, contract: true },
      orderBy: [{ updatedAt: "desc" }]
    }),
    prisma.sesPartnerCost.findMany({
      where: { isActive: true, period },
      include: { contractMember: true },
      orderBy: [{ updatedAt: "desc" }]
    }),
    prisma.monthlyCheckConfirmation.findMany({ where: { period } }),
    prisma.sesRevenue.findMany({ where: { isActive: true, period }, select: { id: true } }),
    prisma.sesExpense.findMany({ where: { isActive: true, period }, select: { id: true } })
  ]);

  const activePartnerCostMemberIds = new Set(purchaseContracts.flatMap((contract) =>
    contract.members.filter((member) => memberActiveInPeriod(member, period)).map((member) => member.id)
  ));
  const activePartnerCosts = filterActivePartnerCostsForOwnPeriod(partnerCosts)
    .filter((cost) => cost.contractMemberId && activePartnerCostMemberIds.has(cost.contractMemberId));

  return c.json(buildMonthlyChecklist({
    period,
    employees,
    payrolls,
    bonuses,
    salesContracts,
    purchaseContracts,
    invoices,
    partnerCosts: activePartnerCosts,
    confirmations,
    revenues,
    expenses
  }));
});

api.post("/monthly-checklist/confirm", async (c) => {
  const permissionDenied = await requireMenu(c, "MONTHLY_CHECK", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json().catch(() => ({}));
  const period = String(body.period || "");
  const checkKey = String(body.checkKey || "");
  if (!isPeriod(period)) return c.json({ message: "\u5bfe\u8c61\u6708\u3092\u6307\u5b9a\u3057\u3066\u304f\u3060\u3055\u3044" }, 400);
  if (checkKey !== individualRevenueExpenseCheckKey) return c.json({ message: "\u78ba\u8a8d\u5bfe\u8c61\u304c\u4e0d\u6b63\u3067\u3059" }, 400);

  const user = currentUser(c);
  const confirmation = await prisma.monthlyCheckConfirmation.upsert({
    where: { period_checkKey: { period, checkKey } },
    update: {
      confirmedByUserId: user.id,
      confirmedByName: user.name,
      confirmedAt: new Date()
    },
    create: {
      period,
      checkKey,
      confirmedByUserId: user.id,
      confirmedByName: user.name
    }
  });
  return c.json(confirmation);
});

api.get("/settings", async (c) => {
  const currentFiscalYear = new Date().getFullYear();
  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear }
  });
  return c.json(settings);
});

api.put("/settings", async (c) => {
  const permissionDenied = await requireMenu(c, "PAYROLL", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json() as Record<string, unknown>;
  const healthInsuranceRate = Number(body.healthInsuranceRate ?? Number(body.socialInsuranceRate || 0) / 2);
  const pensionInsuranceRate = Number(body.pensionInsuranceRate ?? Number(body.socialInsuranceRate || 0) / 2);
  const childCareSupportRate = Number(body.childCareSupportRate || 0);
  const socialInsuranceRate = healthInsuranceRate + pensionInsuranceRate + childCareSupportRate;
  const payrollPeriodData = payrollPeriodDataFromBody(body);
  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {
      currentFiscalYear: Number(body.currentFiscalYear || new Date().getFullYear()),
      fiscalClosingMonth: normalizeClosingMonth(body.fiscalClosingMonth),
      overtimeRate: Number(body.overtimeRate),
      incomeTaxRate: Number(body.incomeTaxRate),
      socialInsuranceRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate: Number(body.employmentInsuranceRate),
      ...payrollPeriodData
    },
    create: {
      id: "default",
      currentFiscalYear: Number(body.currentFiscalYear || new Date().getFullYear()),
      fiscalClosingMonth: normalizeClosingMonth(body.fiscalClosingMonth),
      overtimeRate: Number(body.overtimeRate),
      incomeTaxRate: Number(body.incomeTaxRate),
      socialInsuranceRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate: Number(body.employmentInsuranceRate),
      ...payrollPeriodData
    }
  });
  return c.json(settings);
});

api.use("/ses/*", async (c, next) => {
  const action = c.req.method === "GET" || c.req.method === "HEAD" ? "view" : "edit";
  const path = c.req.path;
  const menus: PermissionMenu[] = path.includes("/ses/company-setting") ? ["SES_MASTERS"] : ["SES"];
  const denied = await requireAnyMenu(c, menus, action);
  if (denied) return denied;
  await next();
});

api.get("/ses/company-setting", async (c) => {

  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: new Date().getFullYear() }
  });
  return c.json(settings);
});

api.put("/ses/company-setting", async (c) => {

  const body = await c.req.json() as Record<string, unknown>;
  const payrollPeriodData = payrollPeriodDataFromBody(body);
  const documentNumberData = documentNumberDataFromBody(body);
  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {
      systemName: nullableText(body.systemName) || "給与管理クラウド",
      invoiceCompanyName: nullableText(body.invoiceCompanyName),
      invoicePostalCode: nullableText(body.invoicePostalCode),
      invoiceAddress: nullableText(body.invoiceAddress),
      invoiceTel: nullableText(body.invoiceTel),
      invoiceRegistrationNo: nullableText(body.invoiceRegistrationNo),
      invoiceBankName: nullableText(body.invoiceBankName),
      invoiceBankCode: nullableText(body.invoiceBankCode),
      invoiceBankBranch: nullableText(body.invoiceBankBranch),
      invoiceBankBranchCode: nullableText(body.invoiceBankBranchCode),
      invoiceBankAccount: nullableText(body.invoiceBankAccount),
      invoiceBankHolder: nullableText(body.invoiceBankHolder),
      fiscalClosingMonth: normalizeClosingMonth(body.fiscalClosingMonth),
      ...payrollPeriodData,
      ...documentNumberData
    },
    create: {
      id: "default",
      systemName: nullableText(body.systemName) || "給与管理クラウド",
      currentFiscalYear: new Date().getFullYear(),
      invoiceCompanyName: nullableText(body.invoiceCompanyName),
      invoicePostalCode: nullableText(body.invoicePostalCode),
      invoiceAddress: nullableText(body.invoiceAddress),
      invoiceTel: nullableText(body.invoiceTel),
      invoiceRegistrationNo: nullableText(body.invoiceRegistrationNo),
      invoiceBankName: nullableText(body.invoiceBankName),
      invoiceBankCode: nullableText(body.invoiceBankCode),
      invoiceBankBranch: nullableText(body.invoiceBankBranch),
      invoiceBankBranchCode: nullableText(body.invoiceBankBranchCode),
      invoiceBankAccount: nullableText(body.invoiceBankAccount),
      invoiceBankHolder: nullableText(body.invoiceBankHolder),
      fiscalClosingMonth: normalizeClosingMonth(body.fiscalClosingMonth),
      ...payrollPeriodData,
      ...documentNumberData
    }
  });
  return c.json(settings);
});

api.get("/fiscal-rates", async (c) => {
  const rates = await prisma.fiscalRate.findMany({ orderBy: { fiscalYear: "desc" } });
  return c.json(rates);
});

api.post("/fiscal-rates", async (c) => {
  const permissionDenied = await requireMenu(c, "RATES", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json();
  const healthInsuranceRate = Number(body.healthInsuranceRate ?? Number(body.socialInsuranceRate || 0) / 2);
  const pensionInsuranceRate = Number(body.pensionInsuranceRate ?? Number(body.socialInsuranceRate || 0) / 2);
  const childCareSupportRate = Number(body.childCareSupportRate || 0);
  const socialInsuranceRate = healthInsuranceRate + pensionInsuranceRate + childCareSupportRate;
  const rate = await prisma.fiscalRate.upsert({
    where: { fiscalYear: Number(body.fiscalYear) },
    update: {
      overtimeRate: Number(body.overtimeRate),
      incomeTaxRate: Number(body.incomeTaxRate),
      socialInsuranceRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate: Number(body.employmentInsuranceRate),
      memo: body.memo || null
    },
    create: {
      fiscalYear: Number(body.fiscalYear),
      overtimeRate: Number(body.overtimeRate),
      incomeTaxRate: Number(body.incomeTaxRate),
      socialInsuranceRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate: Number(body.employmentInsuranceRate),
      memo: body.memo || null
    }
  });
  return c.json(rate);
});

api.get("/income-tax-brackets", async (c) => {
  const fiscalYear = Number(c.req.query("fiscalYear") || new Date().getFullYear());
  const brackets = await prisma.incomeTaxBracket.findMany({
    where: { fiscalYear },
    orderBy: [{ dependentCount: "asc" }, { minTaxable: "asc" }]
  });
  return c.json(brackets);
});

api.post("/income-tax-brackets/import", async (c) => {
  const permissionDenied = await requireMenu(c, "TAX_IMPORT", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json<{ csv?: string }>();
  const rows = parseCsv(body.csv || "");
  const data = rows.map((row) => ({
    fiscalYear: Number(row.fiscalYear),
    dependentCount: Number(row.dependentCount || 0),
    minTaxable: Number(row.minTaxable || 0),
    maxTaxable: row.maxTaxable ? Number(row.maxTaxable) : null,
    taxAmount: Number(row.taxAmount || 0)
  })).filter((row) => row.fiscalYear && row.minTaxable >= 0 && row.taxAmount >= 0);

  if (!data.length) return c.json({ message: "No valid income tax rows" }, 400);

  const fiscalYears = [...new Set(data.map((row) => row.fiscalYear))];
  await prisma.$transaction([
    prisma.incomeTaxBracket.deleteMany({ where: { fiscalYear: { in: fiscalYears } } }),
    prisma.incomeTaxBracket.createMany({ data })
  ]);
  return c.json({ imported: data.length, fiscalYears });
});

api.get("/employees", async (c) => {
  const q = c.req.query("q") || "";
  const period = c.req.query("period") || "";
  const employeeId = await readableEmployeeId(c, payrollEmployeeReadMenus(c.req.query("menu")));
  const employees = await prisma.employee.findMany({
    where: {
      isActive: true,
      id: employeeId || undefined,
      OR: period && isPeriod(period) ? [{ retirementDate: null }, { retirementDate: { gte: `${period}-01` } }] : undefined,
      AND: q ? [{ OR: [{ name: { contains: q, mode: "insensitive" } }, { employeeNo: { contains: q, mode: "insensitive" } }] }] : undefined
    },
    orderBy: { employeeNo: "asc" }
  });
  return c.json(employees);
});

api.get("/customers", async (c) => {
  const permissionDenied = await requireMenu(c, "SES", "view");
  if (permissionDenied) return permissionDenied;

  const q = c.req.query("q") || "";
  const customers = await prisma.customer.findMany({
    where: {
      isActive: true,
      OR: q ? [
        { name: { contains: q, mode: "insensitive" } },
        { code: { contains: q, mode: "insensitive" } },
        { contactName: { contains: q, mode: "insensitive" } }
      ] : undefined
    },
    orderBy: [{ name: "asc" }]
  });
  return c.json(customers);
});

api.post("/customers", async (c) => {
  const permissionDenied = await requireMenu(c, "SES", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json();
  const name = String(body.name || "").trim();
  if (!name) return c.json({ message: "取引先名を入力してください" }, 400);

  const customer = await prisma.customer.create({
    data: {
      name,
      code: nullableText(body.code),
      contactName: nullableText(body.contactName),
      email: nullableText(body.email),
      phone: nullableText(body.phone),
      postalCode: nullableText(body.postalCode),
      address: nullableText(body.address),
      invoiceNumber: nullableText(body.invoiceNumber),
      isSoleProprietor: body.isSoleProprietor === true,
      closingDay: nullableInt(body.closingDay),
      paymentSiteDays: nullableInt(body.paymentSiteDays),
      memo: nullableText(body.memo)
    }
  });
  return c.json(customer, 201);
});

api.put("/customers/:id", async (c) => {
  const permissionDenied = await requireMenu(c, "SES", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json();
  const name = String(body.name || "").trim();
  if (!name) return c.json({ message: "取引先名を入力してください" }, 400);

  const customer = await prisma.customer.update({
    where: { id: c.req.param("id") },
    data: {
      name,
      code: nullableText(body.code),
      contactName: nullableText(body.contactName),
      email: nullableText(body.email),
      phone: nullableText(body.phone),
      postalCode: nullableText(body.postalCode),
      address: nullableText(body.address),
      invoiceNumber: nullableText(body.invoiceNumber),
      isSoleProprietor: body.isSoleProprietor === true,
      closingDay: nullableInt(body.closingDay),
      paymentSiteDays: nullableInt(body.paymentSiteDays),
      memo: nullableText(body.memo)
    }
  });
  return c.json(customer);
});

api.delete("/customers/:id", async (c) => {
  const permissionDenied = await requireMenu(c, "SES", "edit");
  if (permissionDenied) return permissionDenied;

  await prisma.customer.update({ where: { id: c.req.param("id") }, data: { isActive: false } });
  return c.json({ ok: true });
});

api.get("/ses/external-members", async (c) => {

  const q = c.req.query("q") || "";
  const members = await prisma.sesExternalMember.findMany({
    where: {
      isActive: true,
      OR: q ? [
        { name: { contains: q, mode: "insensitive" } },
        { code: { contains: q, mode: "insensitive" } },
        { customer: { name: { contains: q, mode: "insensitive" } } }
      ] : undefined
    },
    include: { customer: true },
    orderBy: [{ name: "asc" }]
  });
  return c.json(members);
});

api.post("/ses/external-members", async (c) => {

  const body = await c.req.json();
  const name = String(body.name || "").trim();
  const customerId = nullableText(body.customerId);
  if (!name) return c.json({ message: "外部メンバー名を入力してください" }, 400);
  if (!customerId) return c.json({ message: "所属会社を選択してください" }, 400);

  const member = await prisma.sesExternalMember.create({
    data: {
      customerId,
      name,
      code: nullableText(body.code),
      email: nullableText(body.email),
      phone: nullableText(body.phone),
      memo: nullableText(body.memo)
    },
    include: { customer: true }
  });
  return c.json(member, 201);
});

api.get("/ses/contracts", async (c) => {

  const q = c.req.query("q") || "";
  const includeEnded = c.req.query("includeEnded") === "true";
  const andWhere: Prisma.SesContractWhereInput[] = [];
  if (!includeEnded) andWhere.push({ OR: [{ endDate: null }, { endDate: { gte: todayIso() } }] });
  if (q) {
    andWhere.push({
      OR: [
        { title: { contains: q, mode: "insensitive" } },
        { contractNo: { contains: q, mode: "insensitive" } },
        { customer: { name: { contains: q, mode: "insensitive" } } }
      ]
    });
  }
  const contracts = await prisma.sesContract.findMany({
    where: {
      isActive: true,
      AND: andWhere.length ? andWhere : undefined
    },
    include: {
      customer: true,
      members: {
        include: { employee: true, externalMember: { include: { customer: true } } },
        orderBy: { createdAt: "asc" }
      }
    },
    orderBy: [{ updatedAt: "desc" }]
  });
  return c.json(contracts);
});

function contractMemberData(member: Record<string, unknown>) {
  const source: SesMemberSource = member.source === "NONE" ? "NONE" : member.source === "EXTERNAL" ? "EXTERNAL" : "EMPLOYEE";
  const employeeId = source === "EMPLOYEE" ? nullableText(member.employeeId) : null;
  const externalMemberId = source === "EXTERNAL" ? nullableText(member.externalMemberId) : null;
  if (source === "EMPLOYEE" && !employeeId) throw new Error("社員メンバーを選択してください");
  if (source === "EXTERNAL" && !externalMemberId) throw new Error("別会社の従業員を選択してください");
  const billingType: SesBillingType = member.billingType === "HOURLY" ? "HOURLY" : member.billingType === "TIME_RANGE" ? "TIME_RANGE" : "FIXED";

  return {
    source,
    employeeId,
    externalMemberId,
    billingType,
    itemDescription: nullableText(member.itemDescription),
    unitPrice: numberOrDefault(member.unitPrice, 0),
    lowerLimitHours: nullableDecimal(member.lowerLimitHours),
    upperLimitHours: nullableDecimal(member.upperLimitHours),
    deductionHourlyRate: numberOrDefault(member.deductionHourlyRate, 0),
    excessHourlyRate: numberOrDefault(member.excessHourlyRate, 0),
    startDate: nullableText(member.startDate),
    endDate: nullableText(member.endDate),
    memo: nullableText(member.memo)
  };
}

function isBlankContractMember(member: Record<string, unknown>) {
  return !nullableText(member.employeeId)
    && !nullableText(member.externalMemberId)
    && !nullableText(member.itemDescription)
    && !nullableText(member.startDate)
    && !nullableText(member.endDate)
    && !nullableText(member.memo)
    && numberOrDefault(member.unitPrice, 0) === 0
    && nullableDecimal(member.lowerLimitHours) === null
    && nullableDecimal(member.upperLimitHours) === null
    && numberOrDefault(member.deductionHourlyRate, 0) === 0
    && numberOrDefault(member.excessHourlyRate, 0) === 0;
}

function contractMembersData(value: unknown) {
  return Array.isArray(value)
    ? value.filter((member): member is Record<string, unknown> => typeof member === "object" && member !== null && !isBlankContractMember(member as Record<string, unknown>)).map(contractMemberData)
    : [];
}

function contractCustomerData(body: Record<string, unknown>) {
  const customerId = nullableText(body.customerId);
  if (customerId) return { customerId, manualCustomerName: null };

  const customerName = nullableText(body.customerName ?? body.manualCustomerName);
  if (!customerName) throw new Error("\u53d6\u5f15\u5148\u3092\u9078\u629e\u3001\u307e\u305f\u306f\u53d6\u5f15\u5148\u540d\u3092\u5165\u529b\u3057\u3066\u304f\u3060\u3055\u3044");
  return { customerId: null, manualCustomerName: customerName };
}

api.post("/ses/contracts", async (c) => {

  const body = await c.req.json();
  const title = String(body.title || "").trim();
  if (!title) return c.json({ message: "契約名を入力してください" }, 400);
  const contractType = body.contractType === "PURCHASE" ? "PURCHASE" : "SALES";

  try {
    const customerData = contractCustomerData(body);
    const members = contractMembersData(body.members);
    const contractNo = nullableText(body.contractNo) || await nextDocumentNumber("CONTRACT", periodFromDateOrToday(body.startDate));
    const contract = await prisma.sesContract.create({
      data: {
        ...customerData,
        contractType,
        contractNo,
        title,
        taxIncluded: booleanOrFalse(body.taxIncluded),
        startDate: nullableText(body.startDate),
        endDate: nullableText(body.endDate),
        memo: nullableText(body.memo),
        members: { create: members }
      },
      include: {
        customer: true,
        members: { include: { employee: true, externalMember: { include: { customer: true } } } }
      }
    });
    return c.json(contract, 201);
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "契約を保存できませんでした" }, 400);
  }
});

api.put("/ses/contracts/:id", async (c) => {

  const body = await c.req.json();
  const title = String(body.title || "").trim();
  if (!title) return c.json({ message: "契約名を入力してください" }, 400);
  const contractType = body.contractType === "PURCHASE" ? "PURCHASE" : "SALES";

  try {
    const customerData = contractCustomerData(body);
    const members = contractMembersData(body.members);
    const contractNo = nullableText(body.contractNo) || await nextDocumentNumber("CONTRACT", periodFromDateOrToday(body.startDate));
    const contract = await prisma.$transaction(async (tx) => {
      await tx.sesContractMember.deleteMany({ where: { contractId: c.req.param("id") } });
      return tx.sesContract.update({
        where: { id: c.req.param("id") },
        data: {
          ...customerData,
          contractType,
          contractNo,
          title,
          taxIncluded: booleanOrFalse(body.taxIncluded),
          startDate: nullableText(body.startDate),
          endDate: nullableText(body.endDate),
          memo: nullableText(body.memo),
          members: { create: members }
        },
        include: {
          customer: true,
          members: { include: { employee: true, externalMember: { include: { customer: true } } } }
        }
      });
    });
    return c.json(contract);
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "契約を保存できませんでした" }, 400);
  }
});

api.delete("/ses/contracts/:id", async (c) => {

  await prisma.sesContract.update({ where: { id: c.req.param("id") }, data: { isActive: false } });
  return c.json({ ok: true });
});

async function purchaseContractForDocument(id: string) {
  const contract = await prisma.sesContract.findUnique({
    where: { id },
    include: {
      customer: true,
      members: {
        include: { employee: true, externalMember: { include: { customer: true } } },
        orderBy: { createdAt: "asc" }
      }
    }
  });
  if (!contract || !contract.isActive) return null;
  return contract;
}

async function contractDocumentCompanySettings(period: string) {
  return prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: periodToFiscalYear(period) }
  });
}

function contractDocumentInput(contract: NonNullable<Awaited<ReturnType<typeof purchaseContractForDocument>>>, settings: Awaited<ReturnType<typeof contractDocumentCompanySettings>>) {
  return {
    issueDate: todayIso(),
    partnerName: contractPartnerName(contract),
    companyName: settings.invoiceCompanyName,
    companyPostalCode: settings.invoicePostalCode,
    companyAddress: settings.invoiceAddress,
    companyTel: settings.invoiceTel,
    contractNo: contract.contractNo,
    purchaseOrderNo: contract.purchaseOrderNo,
    title: contract.title,
    taxIncluded: contract.taxIncluded,
    startDate: contract.startDate,
    endDate: contract.endDate,
    memo: contract.memo,
    members: contract.members
  };
}

api.get("/ses/contracts/:id/contract-pdf", async (c) => {
  const contract = await purchaseContractForDocument(c.req.param("id"));
  if (!contract) return c.json({ message: "契約が見つかりません" }, 404);
  if (contract.contractType !== "PURCHASE") return c.json({ message: "契約書PDFは仕入契約から出力してください" }, 400);
  const period = periodFromDateOrToday(contract.startDate);
  const settings = await contractDocumentCompanySettings(period);
  const pdf = await createBusinessContractPdf(contractDocumentInput(contract, settings));
  await prisma.sesContract.update({
    where: { id: contract.id },
    data: { contractPdfDownloadedAt: new Date() }
  });
  const partnerName = contractPartnerName(contract);
  const fileName = contractDocumentFileName(partnerName, contract.contractNo);
  const fallbackFileName = `contract-${safeFilePart(contract.id)}.pdf`;
  return new Response(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": attachmentDisposition(fileName, fallbackFileName)
    }
  });
});

api.get("/ses/contracts/:id/purchase-order-pdf", async (c) => {
  let contract = await purchaseContractForDocument(c.req.param("id"));
  if (!contract) return c.json({ message: "契約が見つかりません" }, 404);
  if (contract.contractType !== "PURCHASE") return c.json({ message: "発注書PDFは仕入契約から出力してください" }, 400);
  const period = periodFromDateOrToday(contract.startDate);
  if (!contract.purchaseOrderNo) {
    const purchaseOrderNo = await nextDocumentNumber("PURCHASE_ORDER", period);
    contract = await prisma.sesContract.update({
      where: { id: contract.id },
      data: { purchaseOrderNo },
      include: {
        customer: true,
        members: {
          include: { employee: true, externalMember: { include: { customer: true } } },
          orderBy: { createdAt: "asc" }
        }
      }
    });
  }
  const settings = await contractDocumentCompanySettings(period);
  const pdf = await createPurchaseOrderPdf(contractDocumentInput(contract, settings));
  await prisma.sesContract.update({
    where: { id: contract.id },
    data: { purchaseOrderPdfDownloadedAt: new Date() }
  });
  const partnerName = contractPartnerName(contract);
  const fileName = purchaseOrderFileName(partnerName, period);
  const fallbackFileName = `purchase-order-${safeFilePart(contract.id)}.pdf`;
  return new Response(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": attachmentDisposition(fileName, fallbackFileName)
    }
  });
});

api.get("/ses/profit", async (c) => {
  const denied = await requireMenu(c, "SES_PROFIT", "view");
  if (denied) return denied;
  const period = c.req.query("period") || previousYearMonthServer();
  if (!isPeriod(period)) return c.json({ message: "対象年月を指定してください" }, 400);
  const permission = await menuPermission(c, "SES_PROFIT");
  const ownEmployeeId = currentUser(c).employeeId;
  const q = (c.req.query("q") || "").trim().toLocaleLowerCase();
  const [invoices, revenues, expenses, costs, payrolls, bonuses, employees, externals] = await Promise.all([
    prisma.sesInvoice.findMany({ where: { period, isActive: true }, include: { items: true, contract: { include: { members: true } } } }),
    prisma.sesRevenue.findMany({ where: { period, isActive: true } }),
    prisma.sesExpense.findMany({ where: { period, isActive: true } }),
    prisma.sesPartnerCost.findMany({ where: { period, isActive: true }, include: { contractMember: true } }),
    prisma.payroll.findMany({ where: { period, isDeleted: false } }),
    prisma.bonus.findMany({ where: { period, isDeleted: false } }),
    prisma.employee.findMany({ select: { id: true, employeeNo: true, name: true } }),
    prisma.sesExternalMember.findMany({ select: { id: true, name: true, customer: { select: { name: true } } } })
  ]);
  const people = [
    ...employees.map(person => ({ source: "EMPLOYEE" as const, id: person.id, name: `${person.employeeNo} ${person.name}` })),
    ...externals.map(person => ({ source: "EXTERNAL" as const, id: person.id, name: `${person.customer?.name || "所属未設定"} / ${person.name}` }))
  ];
  const entries: ProfitEntry[] = [];
  const review: Array<{ kind: string; id: string; label: string; amount: number; reason: string; taxMode: string; taxRate: number; personKey: string }> = [];
  const addEntry = (entry: ProfitEntry) => {
    if (!permission.canViewAll && !(entry.source === "EMPLOYEE" && entry.id === ownEmployeeId)) return;
    const person = people.find(person => person.source === entry.source && person.id === entry.id);
    entry.name = person?.name || entry.id;
    if (q && !(entry.name || "").toLocaleLowerCase().includes(q)) return;
    entries.push(entry);
  };
  for (const invoice of invoices) {
    for (const item of invoice.items) {
      const person = resolveInvoicePerson(item, invoice.contract?.members || []);
      const label = `${invoice.invoiceNo || invoice.title} / ${item.description}`;
      addEntry({ ...person, category: "invoice", amount: item.amount, label });
      if (permission.canViewAll) review.push({ kind: "invoice", id: item.id, label, amount: item.amount, reason: person ? "設定済み" : "個人未割当", taxMode: "EXCLUSIVE", taxRate: 0, personKey: person ? `${person.source}:${person.id}` : "" });
    }
  }
  for (const [kind, records] of [["revenue", revenues], ["expense", expenses]] as const) {
    for (const record of records) {
      const person = resolveInvoicePerson(record, []);
      addEntry({ ...person, category: kind, amount: record.amount, taxMode: record.taxMode, taxRate: Number(record.taxRate), label: record.title });
      if (permission.canViewAll) review.push({ kind, id: record.id, label: record.title, amount: record.amount,
        reason: !record.taxMode ? "税区分未設定" : !person ? "個人未割当" : "設定済み", taxMode: record.taxMode || "", taxRate: Number(record.taxRate), personKey: person ? `${person.source}:${person.id}` : "" });
    }
  }
  for (const cost of filterActivePartnerCostsForOwnPeriod(costs)) {
    addEntry({ ...resolveInvoicePerson(cost, []), category: "partner", amount: cost.amount, taxMode: "INCLUSIVE", taxRate: 0.1, label: cost.title });
  }
  for (const [category, records] of [["payroll", payrolls], ["bonus", bonuses]] as const) {
    for (const record of records) {
      addEntry({ source: "EMPLOYEE", id: record.employeeId, category, amount: "grossPay" in record ? record.grossPay : record.bonusAmount });
      addEntry({ source: "EMPLOYEE", id: record.employeeId, category: "insurance", amount: record.socialInsurance });
    }
  }
  return c.json({ period, ...buildPersonalProfit(entries), review,
    people: permission.canViewAll ? people : people.filter(person => person.source === "EMPLOYEE" && person.id === ownEmployeeId),
    canManage: permission.canViewAll && permission.canEdit });
});

api.post("/ses/profit/assignments", async (c) => {
  const permission = await menuPermission(c, "SES_PROFIT");
  if (!permission.canEdit || !permission.canViewAll) return c.json({ message: "権限がありません" }, 403);
  const body = await c.req.json();
  const employeeId = nullableText(body.employeeId);
  const externalMemberId = nullableText(body.externalMemberId);
  if (employeeId && externalMemberId) return c.json({ message: "対象者は1名を指定してください" }, 400);
  if (employeeId && !await prisma.employee.findUnique({ where: { id: employeeId } })) return c.json({ message: "社員が見つかりません" }, 400);
  if (externalMemberId && !await prisma.sesExternalMember.findUnique({ where: { id: externalMemberId } })) return c.json({ message: "外部メンバーが見つかりません" }, 400);
  const id = String(body.id || "");
  if (body.kind === "invoice") {
    if (!employeeId && !externalMemberId) return c.json({ message: "対象者を選択してください" }, 400);
    await prisma.sesInvoiceItem.update({ where: { id }, data: { employeeId, externalMemberId } });
  } else if (body.kind === "revenue" || body.kind === "expense") {
    const taxMode = String(body.taxMode || "");
    const taxRate = Number(body.taxRate);
    if (!["EXCLUSIVE", "INCLUSIVE", "EXEMPT"].includes(taxMode) || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) return c.json({ message: "税区分・税率を確認してください" }, 400);
    const data = { employeeId, externalMemberId, taxMode, taxRate };
    if (body.kind === "revenue") await prisma.sesRevenue.update({ where: { id }, data });
    else await prisma.sesExpense.update({ where: { id }, data });
  } else return c.json({ message: "対象が不正です" }, 400);
  return c.json({ ok: true });
});

api.get("/ses/revenues", async (c) => {

  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: new Date().getFullYear() }
  });
  const closingMonth = normalizeClosingMonth(c.req.query("closingMonth") || settings.fiscalClosingMonth);
  const fiscalYear = Number(c.req.query("fiscalYear") || settings.currentFiscalYear || fiscalYearFromDateByClosingMonth(new Date(), closingMonth));
  const q = c.req.query("q") || "";
  const { startPeriod, endPeriod } = fiscalPeriodRange(fiscalYear, closingMonth);
  const periods = monthPeriods(startPeriod, endPeriod);
  const [revenues, expenses, partnerCosts, invoices, payrolls, bonuses] = await Promise.all([
    prisma.sesRevenue.findMany({
      where: {
        isActive: true,
        period: { gte: startPeriod, lte: endPeriod },
        OR: q ? [
          { title: { contains: q, mode: "insensitive" } },
          { memo: { contains: q, mode: "insensitive" } },
          { customer: { name: { contains: q, mode: "insensitive" } } },
          { contract: { title: { contains: q, mode: "insensitive" } } },
          { employee: { name: { contains: q, mode: "insensitive" } } },
          { externalMember: { name: { contains: q, mode: "insensitive" } } }
        ] : undefined
      },
      include: {
        customer: true,
        contract: true,
        employee: true,
        externalMember: { include: { customer: true } }
      },
      orderBy: [{ period: "asc" }, { updatedAt: "desc" }]
    }),
    prisma.sesExpense.findMany({
      where: {
        isActive: true,
        period: { gte: startPeriod, lte: endPeriod },
        OR: q ? [
          { title: { contains: q, mode: "insensitive" } },
          { memo: { contains: q, mode: "insensitive" } },
          { customer: { name: { contains: q, mode: "insensitive" } } },
          { contract: { title: { contains: q, mode: "insensitive" } } },
          { employee: { name: { contains: q, mode: "insensitive" } } },
          { externalMember: { name: { contains: q, mode: "insensitive" } } }
        ] : undefined
      },
      include: {
        customer: true,
        contract: true,
        employee: true,
        externalMember: { include: { customer: true } }
      },
      orderBy: [{ period: "asc" }, { updatedAt: "desc" }]
    }),
    prisma.sesPartnerCost.findMany({
      where: { isActive: true, period: { gte: startPeriod, lte: endPeriod } },
      include: {
        customer: true,
        contract: true,
        contractMember: true,
        employee: true,
        externalMember: { include: { customer: true } }
      },
      orderBy: [{ period: "asc" }, { updatedAt: "desc" }]
    }),
    prisma.sesInvoice.findMany({
      where: { isActive: true, period: { gte: startPeriod, lte: endPeriod } },
      select: { period: true, totalAmount: true }
    }),
    prisma.payroll.findMany({
      where: { isDeleted: false, period: { gte: startPeriod, lte: endPeriod } },
      select: { period: true, grossPay: true, socialInsurance: true }
    }),
    prisma.bonus.findMany({
      where: { isDeleted: false, period: { gte: startPeriod, lte: endPeriod } },
      select: { period: true, bonusAmount: true, socialInsurance: true }
    })
  ]);
  const activePartnerCosts = filterActivePartnerCostsForOwnPeriod(partnerCosts);
  const monthlyTotals = periods.map((period) => {
    const invoiceRevenueAmount = invoices.filter((invoice) => invoice.period === period).reduce((sum, invoice) => sum + invoice.totalAmount, 0);
    const individualRevenueAmount = revenues.filter((revenue) => revenue.period === period).reduce((sum, revenue) => sum + revenue.amount, 0);
    const payrollAmount = payrolls.filter((payroll) => payroll.period === period).reduce((sum, payroll) => sum + payroll.grossPay, 0);
    const bonusAmount = bonuses.filter((bonus) => bonus.period === period).reduce((sum, bonus) => sum + bonus.bonusAmount, 0);
    const payrollSocialAmount = payrolls.filter((payroll) => payroll.period === period).reduce((sum, payroll) => sum + payroll.socialInsurance, 0);
    const bonusSocialAmount = bonuses.filter((bonus) => bonus.period === period).reduce((sum, bonus) => sum + bonus.socialInsurance, 0);
    const socialInsuranceAmount = payrollSocialAmount + bonusSocialAmount;
    const partnerCostAmount = activePartnerCosts.filter((cost) => cost.period === period).reduce((sum, cost) => sum + cost.amount, 0);
    const individualExpenseAmount = expenses.filter((expense) => expense.period === period).reduce((sum, expense) => sum + expense.amount, 0);
    const revenueAmount = invoiceRevenueAmount + individualRevenueAmount;
    const expenseAmount = payrollAmount + bonusAmount + socialInsuranceAmount + partnerCostAmount + individualExpenseAmount;
    return {
      period,
      amount: revenueAmount,
      revenueAmount,
      invoiceRevenueAmount,
      individualRevenueAmount,
      expenseAmount,
      payrollAmount,
      bonusAmount,
      socialInsuranceAmount,
      partnerCostAmount,
      individualExpenseAmount,
      profitAmount: revenueAmount - expenseAmount
    };
  });
  return c.json({
    fiscalYear,
    closingMonth,
    startPeriod,
    endPeriod,
    totalAmount: monthlyTotals.reduce((sum, row) => sum + row.revenueAmount, 0),
    totalRevenueAmount: monthlyTotals.reduce((sum, row) => sum + row.revenueAmount, 0),
    totalExpenseAmount: monthlyTotals.reduce((sum, row) => sum + row.expenseAmount, 0),
    totalProfitAmount: monthlyTotals.reduce((sum, row) => sum + row.profitAmount, 0),
    monthlyTotals,
    revenues,
    expenses,
    partnerCosts
  });
});

async function revenueData(body: Record<string, unknown>) {
  const period = String(body.period || "");
  const title = String(body.title || "").trim();
  const amount = numberOrDefault(body.amount, 0);
  const contractId = nullableText(body.contractId);
  const employeeId = nullableText(body.employeeId);
  const externalMemberId = nullableText(body.externalMemberId);
  if (!isPeriod(period)) throw new Error("売上月を指定してください");
  if (!title) throw new Error("売上名を入力してください");
  if (!employeeId && !externalMemberId) throw new Error("社員または外部メンバーを選択してください");

  let customerId = nullableText(body.customerId);
  if (contractId) {
    const contract = await prisma.sesContract.findUnique({ where: { id: contractId }, select: { customerId: true } });
    customerId = contract?.customerId || customerId;
  }

  return {
    period,
    customerId,
    contractId,
    employeeId,
    externalMemberId,
    title,
    amount,
    memo: nullableText(body.memo)
  };
}

api.post("/ses/revenues", async (c) => {

  try {
    const body = await c.req.json();
    const revenue = await prisma.sesRevenue.create({
      data: await revenueData(body),
      include: {
        customer: true,
        contract: true,
        employee: true,
        externalMember: { include: { customer: true } }
      }
    });
    return c.json(revenue, 201);
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "売上を保存できませんでした" }, 400);
  }
});

api.put("/ses/revenues/:id", async (c) => {

  try {
    const body = await c.req.json();
    const revenue = await prisma.sesRevenue.update({
      where: { id: c.req.param("id") },
      data: await revenueData(body),
      include: {
        customer: true,
        contract: true,
        employee: true,
        externalMember: { include: { customer: true } }
      }
    });
    return c.json(revenue);
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "売上を保存できませんでした" }, 400);
  }
});

api.delete("/ses/revenues/:id", async (c) => {

  await prisma.sesRevenue.update({ where: { id: c.req.param("id") }, data: { isActive: false } });
  return c.json({ ok: true });
});

async function expenseData(body: Record<string, unknown>) {
  const expenseDate = nullableText(body.expenseDate);
  const period = expenseDate ? expenseDate.slice(0, 7) : String(body.period || "");
  const accountCode = body.accountCode == null || body.accountCode === "" ? null : Number(body.accountCode);
  const accountTitle = accountCode == null ? nullableText(body.accountTitle) : expenseAccountTitle(accountCode);
  const title = accountTitle || String(body.title || "").trim();
  const amount = numberOrDefault(body.amount, 0);
  const contractId = nullableText(body.contractId);
  if (!isPeriod(period)) throw new Error("支出月を指定してください");
  if (expenseDate && !/^\d{4}-\d{2}-\d{2}$/.test(expenseDate)) throw new Error("対象年月日をYYYY-MM-DD形式で指定してください");
  if (accountCode != null && !accountTitle) throw new Error("勘定科目を選択してください");
  if (!title) throw new Error("支出名を入力してください");

  let customerId = nullableText(body.customerId);
  if (contractId) {
    const contract = await prisma.sesContract.findUnique({ where: { id: contractId }, select: { customerId: true } });
    customerId = contract?.customerId || customerId;
  }

  return {
    period,
    expenseDate,
    accountCode,
    accountTitle,
    customerId,
    contractId,
    employeeId: nullableText(body.employeeId),
    externalMemberId: nullableText(body.externalMemberId),
    title,
    amount,
    memo: nullableText(body.memo)
  };
}

api.get("/ses/expenses", async (c) => {

  const period = c.req.query("period") || previousYearMonthServer();
  if (!isPeriod(period)) return c.json({ message: "経費対象月を指定してください" }, 400);
  const expenses = await prisma.sesExpense.findMany({
    where: { isActive: true, period },
    include: {
      customer: true,
      contract: true,
      employee: true,
      externalMember: { include: { customer: true } }
    },
    orderBy: [{ expenseDate: "asc" }, { updatedAt: "desc" }]
  });
  return c.json({ period, expenses });
});

api.post("/ses/expenses", async (c) => {

  try {
    const body = await c.req.json();
    const expense = await prisma.sesExpense.create({
      data: await expenseData(body),
      include: {
        customer: true,
        contract: true,
        employee: true,
        externalMember: { include: { customer: true } }
      }
    });
    await writeAuditLog(prisma, {
      user: currentUser(c),
      targetType: "EXPENSE",
      targetId: expense.id,
      targetLabel: `${expense.expenseDate || expense.period} ${expense.title}`,
      action: "CREATE",
      after: expense
    });
    return c.json(expense, 201);
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "支出を保存できませんでした" }, 400);
  }
});

api.put("/ses/expenses/:id", async (c) => {

  try {
    const body = await c.req.json();
    const before = await prisma.sesExpense.findUnique({ where: { id: c.req.param("id") } });
    const expense = await prisma.sesExpense.update({
      where: { id: c.req.param("id") },
      data: await expenseData(body),
      include: {
        customer: true,
        contract: true,
        employee: true,
        externalMember: { include: { customer: true } }
      }
    });
    await writeAuditLog(prisma, {
      user: currentUser(c),
      targetType: "EXPENSE",
      targetId: expense.id,
      targetLabel: `${expense.expenseDate || expense.period} ${expense.title}`,
      action: "UPDATE",
      before,
      after: expense
    });
    return c.json(expense);
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "支出を保存できませんでした" }, 400);
  }
});

api.delete("/ses/expenses/:id", async (c) => {

  const before = await prisma.sesExpense.findUniqueOrThrow({ where: { id: c.req.param("id") } });
  const expense = await prisma.sesExpense.update({ where: { id: c.req.param("id") }, data: { isActive: false } });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "EXPENSE",
    targetId: expense.id,
    targetLabel: `${expense.expenseDate || expense.period} ${expense.title}`,
    action: "DELETE",
    before,
    after: expense
  });
  return c.json({ ok: true });
});

api.post("/ses/expenses/batch", async (c) => {

  try {
    const body = await c.req.json();
    const rows = expenseRowsToSave(Array.isArray(body.rows) ? body.rows : []);
    const saved = [];
    for (const row of rows) {
      const data = await expenseData(row);
      const before = row.id ? await prisma.sesExpense.findUnique({ where: { id: row.id } }) : null;
      if (before) {
        data.employeeId = before.employeeId;
        data.externalMemberId = before.externalMemberId;
      }
      const expense = row.id
        ? await prisma.sesExpense.update({
          where: { id: row.id },
          data,
          include: {
            customer: true,
            contract: true,
            employee: true,
            externalMember: { include: { customer: true } }
          }
        })
        : await prisma.sesExpense.create({
          data,
          include: {
            customer: true,
            contract: true,
            employee: true,
            externalMember: { include: { customer: true } }
          }
        });
      await writeAuditLog(prisma, {
        user: currentUser(c),
        targetType: "EXPENSE",
        targetId: expense.id,
        targetLabel: `${expense.expenseDate || expense.period} ${expense.title}`,
        action: before ? "UPDATE" : "CREATE",
        before,
        after: expense
      });
      saved.push(expense);
    }
    return c.json({ savedCount: saved.length, expenses: saved });
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "経費を保存できませんでした" }, 400);
  }
});

api.get("/ses/partner-costs", async (c) => {

  const period = c.req.query("period") || previousYearMonthServer();
  if (!isPeriod(period)) return c.json({ message: "外注費対象月を指定してください" }, 400);
  const contracts = await prisma.sesContract.findMany({
    where: {
      isActive: true,
      contractType: "PURCHASE",
      OR: [{ startDate: null }, { startDate: { lte: `${period}-31` } }],
      AND: [{ OR: [{ endDate: null }, { endDate: { gte: `${period}-01` } }] }]
    },
    include: {
      customer: true,
      members: {
        include: { employee: true, externalMember: { include: { customer: true } } },
        orderBy: { createdAt: "asc" }
      }
    },
    orderBy: [{ updatedAt: "desc" }]
  });
  const costs = filterActivePartnerCostsForOwnPeriod(await prisma.sesPartnerCost.findMany({
    where: { isActive: true, period },
    include: {
      customer: true,
      contract: true,
      contractMember: true,
      employee: true,
      externalMember: { include: { customer: true } }
    },
    orderBy: [{ updatedAt: "desc" }]
  }));
  return c.json({ period, contracts, costs });
});

function previousYearMonthServer() {
  const { year, month } = tokyoDateParts();
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
}

function partnerCostTitle(member: {
  itemDescription?: string | null;
  employee?: { name: string } | null;
  externalMember?: { name: string; customer?: { name: string } | null } | null;
  source: string;
}) {
  if (member.itemDescription) return member.itemDescription;
  if (member.source === "NONE") return "外注費";
  if (member.source === "EMPLOYEE") return member.employee?.name || "社員作業費";
  const company = member.externalMember?.customer?.name;
  const name = member.externalMember?.name || "外部メンバー作業費";
  return company ? `${company} ${name}` : name;
}

api.post("/ses/partner-costs", async (c) => {

  const body = await c.req.json();
  const period = String(body.period || "");
  if (!isPeriod(period)) return c.json({ message: "外注費対象月を指定してください" }, 400);
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) return c.json({ message: "外注費明細がありません" }, 400);

  const saved = [];
  for (const item of items) {
    const contractMemberId = nullableText(item.contractMemberId);
    const amount = numberOrDefault(item.amount, 0);
    if (!contractMemberId) continue;
    const member = await prisma.sesContractMember.findUnique({
      where: { id: contractMemberId },
      include: {
        contract: true,
        employee: true,
        externalMember: { include: { customer: true } }
      }
    });
    if (!member || !member.contract.isActive || member.contract.contractType !== "PURCHASE") continue;
    if (!memberActiveInPeriod(member, period)) continue;
    const data = {
      period,
      customerId: member.contract.customerId,
      contractId: member.contractId,
      contractMemberId: member.id,
      employeeId: member.employeeId,
      externalMemberId: member.externalMemberId,
      title: nullableText(item.title) || partnerCostTitle(member),
      amount,
      memo: nullableText(item.memo)
    };
    const existing = await prisma.sesPartnerCost.findFirst({
      where: {
        isActive: true,
        period,
        OR: [
          { contractMemberId: member.id },
          {
            contractId: member.contractId,
            employeeId: member.employeeId,
            externalMemberId: member.externalMemberId,
            title: data.title
          }
        ]
      }
    });
    const savedCost = existing
      ? await prisma.sesPartnerCost.update({ where: { id: existing.id }, data })
      : await prisma.sesPartnerCost.create({ data });
    await writeAuditLog(prisma, {
      user: currentUser(c),
      targetType: "PARTNER_COST",
      targetId: savedCost.id,
      targetLabel: `${savedCost.period} ${savedCost.title}`,
      action: existing ? "UPDATE" : "CREATE",
      before: existing,
      after: savedCost
    });
    saved.push(savedCost);
  }
  return c.json({ saved: saved.length });
});

api.post("/ses/partner-costs/repair", async (c) => {
  const denied = requireRole(c, "ADMIN");
  if (denied) return denied;

  const body = await c.req.json().catch(() => ({}));
  const period = String(body.period || "");
  if (!isPeriod(period)) return c.json({ message: "外注費の対象月を指定してください" }, 400);

  const costs = await prisma.sesPartnerCost.findMany({
    where: { period },
    select: { id: true, period: true, isActive: true },
    orderBy: [{ period: "asc" }, { updatedAt: "desc" }]
  });
  const plan = planPartnerCostPeriodDelete(costs, period);
  if (plan.deleteIds.length) {
    const beforeCosts = await prisma.sesPartnerCost.findMany({
      where: { id: { in: plan.deleteIds } }
    });
    await prisma.sesPartnerCost.updateMany({
      where: { id: { in: plan.deleteIds } },
      data: { isActive: false }
    });
    for (const before of beforeCosts) {
      await writeAuditLog(prisma, {
        user: currentUser(c),
        targetType: "PARTNER_COST",
        targetId: before.id,
        targetLabel: `${before.period} ${before.title}`,
        action: "DELETE",
        before,
        after: { ...before, isActive: false }
      });
    }
  }
  return c.json({
    scannedCount: plan.scannedCount,
    deactivatedCount: plan.deleteIds.length,
    period
  });
});

api.get("/ses/invoices", async (c) => {

  const q = c.req.query("q") || "";
  const period = c.req.query("period") || "";
  const invoices = await prisma.sesInvoice.findMany({
    where: {
      isActive: true,
      period: period || undefined,
      OR: q ? [
        { title: { contains: q, mode: "insensitive" } },
        { invoiceNo: { contains: q, mode: "insensitive" } },
        { customer: { name: { contains: q, mode: "insensitive" } } },
        { contract: { title: { contains: q, mode: "insensitive" } } }
      ] : undefined
    },
    include: { customer: true, contract: true, items: { orderBy: { createdAt: "asc" } } },
    orderBy: [{ issueDate: "desc" }, { updatedAt: "desc" }]
  });
  return c.json(invoices);
});

function memberDisplayName(member: { source: string; employee?: { name: string } | null; externalMember?: { name: string; customer?: { name: string } | null } | null }) {
  if (member.source === "NONE") return "指定なし";
  if (member.source === "EMPLOYEE") return member.employee?.name || "社員未設定";
  const company = member.externalMember?.customer?.name;
  const name = member.externalMember?.name || "外部メンバー未設定";
  return company ? `${company} ${name}` : name;
}

function invoiceItemFromContractMember(member: {
  id: string;
  billingType: string;
  itemDescription?: string | null;
  unitPrice: number;
  lowerLimitHours?: unknown;
  upperLimitHours?: unknown;
  deductionHourlyRate: number;
  excessHourlyRate: number;
  employee?: { name: string } | null;
  externalMember?: { name: string; customer?: { name: string } | null } | null;
  source: string;
}, workHoursByMember: Record<string, unknown>) {
  const range = member.billingType === "TIME_RANGE"
    ? `（${member.lowerLimitHours ?? "-"}-${member.upperLimitHours ?? "-"}h）`
    : "";
  const description = member.itemDescription || `${memberDisplayName(member)} 作業費${range}`;
  if (member.billingType === "HOURLY") {
    const rawWorkHours = workHoursByMember[member.id];
    if (rawWorkHours === undefined || rawWorkHours === null || rawWorkHours === "") {
      throw new Error(`${description} の作業時間を入力してください`);
    }
    const workHours = Number(rawWorkHours);
    if (!Number.isFinite(workHours)) throw new Error(`${description} の作業時間が不正です`);

    const standardHours = member.upperLimitHours == null ? null : Number(member.upperLimitHours);
    const hourlyRate = Number(member.unitPrice || 0);
    const overtimeRate = Number(member.excessHourlyRate || hourlyRate);
    const normalHours = standardHours === null ? workHours : Math.min(workHours, standardHours);
    const overtimeHours = standardHours === null ? 0 : Math.max(0, Number((workHours - standardHours).toFixed(2)));
    const items = [{
      description: `${description} 時給（${workHours}h）`,
      quantity: Number(normalHours.toFixed(2)),
      unit: "時間",
      unitPrice: hourlyRate,
      amount: Math.round(normalHours * hourlyRate)
    }];
    if (overtimeHours > 0 && standardHours !== null) {
      items.push({
        description: timeAdjustmentDescription(description, "EXCESS", workHours, "営業時間", standardHours),
        quantity: overtimeHours,
        unit: "時間",
        unitPrice: overtimeRate,
        amount: Math.round(overtimeHours * overtimeRate)
      });
    }
    return items;
  }

  const amount = Number(member.unitPrice || 0);
  const items = [{
    description,
    quantity: 1,
    unit: "人月",
    unitPrice: amount,
    amount
  }];

  if (member.billingType !== "TIME_RANGE") return items;

  const rawWorkHours = workHoursByMember[member.id];
  if (rawWorkHours === undefined || rawWorkHours === null || rawWorkHours === "") {
    throw new Error(`${description} の作業時間を入力してください`);
  }
  const workHours = Number(rawWorkHours);
  if (!Number.isFinite(workHours)) throw new Error(`${description} の作業時間が不正です`);

  const lowerLimitHours = member.lowerLimitHours == null ? null : Number(member.lowerLimitHours);
  const upperLimitHours = member.upperLimitHours == null ? null : Number(member.upperLimitHours);
  if (lowerLimitHours !== null && workHours < lowerLimitHours) {
    const shortageHours = Number((lowerLimitHours - workHours).toFixed(2));
    const unitPrice = Number(member.deductionHourlyRate || 0);
    items.push({
      description: timeAdjustmentDescription(description, "DEDUCTION", workHours, "下限", lowerLimitHours),
      quantity: shortageHours,
      unit: "時間",
      unitPrice: -unitPrice,
      amount: -Math.round(shortageHours * unitPrice)
    });
  }
  if (upperLimitHours !== null && workHours > upperLimitHours) {
    const excessHours = Number((workHours - upperLimitHours).toFixed(2));
    const unitPrice = Number(member.excessHourlyRate || 0);
    items.push({
      description: timeAdjustmentDescription(description, "EXCESS", workHours, "上限", upperLimitHours),
      quantity: excessHours,
      unit: "時間",
      unitPrice,
      amount: Math.round(excessHours * unitPrice)
    });
  }
  return items;
}

type SesInvoiceItemData = ReturnType<typeof invoiceItemFromContractMember>[number];

function taxExcludedAmount(amount: number, taxRate: number) {
  return Math.round(amount / (1 + taxRate));
}

function taxExcludedInvoiceItems(items: SesInvoiceItemData[], taxRate: number) {
  return items.map((item) => {
    const amount = taxExcludedAmount(item.amount, taxRate);
    const quantity = Number(item.quantity || 1);
    return {
      ...item,
      amount,
      unitPrice: quantity ? Math.round(amount / quantity) : amount
    };
  });
}

function periodFromDateOrToday(value: unknown) {
  const text = nullableText(value);
  if (text && /^\d{4}-\d{2}/.test(text)) return text.slice(0, 7);
  return todayIso().slice(0, 7);
}

function patternForDocumentType(settings: DocumentNumberSettings, documentType: string) {
  const normalized = normalizeDocumentNumberSettings(settings);
  if (documentType === "CONTRACT") return normalized.contractNoPattern;
  if (documentType === "PURCHASE_ORDER") return normalized.purchaseOrderNoPattern;
  return normalized.invoiceNoPattern;
}

async function nextDocumentNumber(documentType: "INVOICE" | "CONTRACT" | "PURCHASE_ORDER", period: string) {
  const settings = normalizeDocumentNumberSettings(await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: periodToFiscalYear(period) }
  }));
  const periodKey = documentNumberPeriodKey(settings.documentNumberResetType, period);
  const sequence = await prisma.documentNumberSequence.upsert({
    where: { documentType_periodKey: { documentType, periodKey } },
    update: { nextSeq: { increment: 1 } },
    create: { documentType, periodKey, nextSeq: 2 }
  });
  return formatDocumentNumber(patternForDocumentType(settings, documentType), period, sequence.nextSeq - 1, settings.documentNumberSeqDigits);
}

async function nextSesInvoiceNo(period: string) {
  return nextDocumentNumber("INVOICE", period);
}

api.post("/ses/invoices/generate", async (c) => {

  const body = await c.req.json();
  const contractId = nullableText(body.contractId);
  const period = String(body.period || "");
  if (!contractId) return c.json({ message: "契約を選択してください" }, 400);
  if (!isPeriod(period)) return c.json({ message: "請求対象月を指定してください" }, 400);

  const contract = await prisma.sesContract.findUnique({
    where: { id: contractId },
    include: {
      customer: true,
      members: { include: { employee: true, externalMember: { include: { customer: true } } }, orderBy: { createdAt: "asc" } }
    }
  });
  if (!contract || !contract.isActive) return c.json({ message: "契約が見つかりません" }, 404);
  if (contract.contractType !== "SALES") return c.json({ message: "請求書は請求契約から作成してください" }, 400);

  if (!contract.customerId || !contract.customer) {
    return c.json({ message: "\u8acb\u6c42\u66f8\u4f5c\u6210\u306b\u306f\u53d6\u5f15\u5148\u767b\u9332\u304c\u5fc5\u8981\u3067\u3059" }, 400);
  }

  const existingInvoice = await prisma.sesInvoice.findFirst({
    where: { contractId, period, isActive: true },
    select: { invoiceNo: true }
  });
  if (existingInvoice) {
    return c.json({ message: `同じ契約・同じ月の請求書は作成済みです（${existingInvoice.invoiceNo || "番号なし"}）` }, 409);
  }

  const issueDate = nullableText(body.issueDate) || todayIso();
  const dueDate = nullableText(body.dueDate) || addDaysIso(endOfMonthIso(period), contract.customer.paymentSiteDays || 30);
  const workHoursByMember = (body.workHoursByMember || {}) as Record<string, unknown>;
  let items: SesInvoiceItemData[];
  try {
    items = filterActiveMembersForPeriod(contract.members, period).flatMap((member) => invoiceItemFromContractMember(member, workHoursByMember).map(item => ({
      ...item,
      employeeId: member.employeeId,
      externalMemberId: member.externalMemberId
    })));
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "請求明細を作成できませんでした" }, 400);
  }
  const taxRate = numberOrDefault(body.taxRate, 0.1);
  const grossAmount = items.reduce((sum, item) => sum + item.amount, 0);
  if (contract.taxIncluded) items = taxExcludedInvoiceItems(items, taxRate);
  const subtotal = items.reduce((sum, item) => sum + item.amount, 0);
  const taxAmount = contract.taxIncluded ? grossAmount - subtotal : Math.round(subtotal * taxRate);
  const totalAmount = contract.taxIncluded ? grossAmount : subtotal + taxAmount;
  const invoiceNo = nullableText(body.invoiceNo) || await nextSesInvoiceNo(period);
  const title = nullableText(body.title) || `${period} ${contract.title}`;

  try {
    const invoice = await prisma.sesInvoice.create({
      data: {
        customerId: contract.customerId,
        contractId: contract.id,
        period,
        invoiceNo,
        issueDate,
        dueDate,
        title,
        subtotal,
        taxRate,
        taxAmount,
        totalAmount,
        note: nullableText(body.note),
        items: { create: items }
      },
      include: { customer: true, contract: true, items: { orderBy: { createdAt: "asc" } } }
    });
    await writeAuditLog(prisma, {
      user: currentUser(c),
      targetType: "INVOICE",
      targetId: invoice.id,
      targetLabel: `${invoice.period} ${invoice.invoiceNo || invoice.title}`,
      action: "CREATE",
      after: invoice
    });
    return c.json(invoice, 201);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return c.json({ message: "同じ契約・同じ月の請求書は作成済みです" }, 409);
    }
    throw error;
  }
});

api.delete("/ses/invoices/:id", async (c) => {

  const before = await prisma.sesInvoice.findUniqueOrThrow({
    where: { id: c.req.param("id") },
    include: { customer: true, contract: true, items: { orderBy: { createdAt: "asc" } } }
  });
  const invoice = await prisma.sesInvoice.update({
    where: { id: c.req.param("id") },
    data: { isActive: false },
    include: { customer: true, contract: true, items: { orderBy: { createdAt: "asc" } } }
  });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "INVOICE",
    targetId: invoice.id,
    targetLabel: `${invoice.period} ${invoice.invoiceNo || invoice.title}`,
    action: "DELETE",
    before,
    after: invoice
  });
  return c.json({ ok: true });
});

api.get("/ses/invoices/:id/pdf", async (c) => {

  const invoice = await prisma.sesInvoice.findUnique({
    where: { id: c.req.param("id") },
    include: { customer: true, items: { orderBy: { createdAt: "asc" } } }
  });
  if (!invoice || !invoice.isActive) return c.json({ message: "請求書が見つかりません" }, 404);
  const settings = await prisma.companySetting.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", currentFiscalYear: new Date().getFullYear() }
  });

  const pdf = await createInvoicePdf({
    invoiceNo: invoice.invoiceNo,
    period: invoice.period,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    title: invoice.title,
    customerName: invoice.customer.name,
    customerAddress: invoice.customer.address,
    customerInvoiceNumber: invoice.customer.invoiceNumber,
    subtotal: invoice.subtotal,
    taxAmount: invoice.taxAmount,
    totalAmount: invoice.totalAmount,
    note: invoice.note,
    companyName: settings.invoiceCompanyName,
    companyPostalCode: settings.invoicePostalCode,
    companyAddress: settings.invoiceAddress,
    companyTel: settings.invoiceTel,
    companyRegistrationNo: settings.invoiceRegistrationNo,
    bankName: settings.invoiceBankName,
    bankCode: settings.invoiceBankCode,
    bankBranch: settings.invoiceBankBranch,
    bankBranchCode: settings.invoiceBankBranchCode,
    bankAccount: settings.invoiceBankAccount,
    bankHolder: settings.invoiceBankHolder,
    items: invoice.items.map((item) => ({
      description: item.description,
      quantity: Number(item.quantity),
      unit: item.unit,
      unitPrice: item.unitPrice,
      amount: item.amount
    }))
  });
  const fileName = invoiceFileName(invoice.customer.name, invoice.period);
  const fallbackFileName = `invoice-${periodForFile(invoice.period)}-${safeFilePart(invoice.customer.id)}.pdf`;
  await prisma.sesInvoice.update({
    where: { id: invoice.id },
    data: { pdfDownloadedAt: new Date() }
  });
  return new Response(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": attachmentDisposition(fileName, fallbackFileName)
    }
  });
});

api.post("/employees", async (c) => {
  const permissionDenied = await requireMenu(c, "PAYROLL_EMPLOYEES", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json();
  const employeeNo = nullableText(body.employeeNo);
  const name = nullableText(body.name);
  if (!employeeNo) return c.json({ message: "社員番号を入力してください" }, 400);
  if (!name) return c.json({ message: "氏名を入力してください" }, 400);

  try {
    const employee = await prisma.employee.create({
      data: {
        employeeNo,
        name,
        position: nullableText(body.position),
        department: nullableText(body.department),
        hireDate: nullableText(body.hireDate),
        retirementDate: nullableText(body.retirementDate),
        employmentStatus: ["ACTIVE", "LEAVE", "RETIRED"].includes(String(body.employmentStatus || "")) ? String(body.employmentStatus) : "ACTIVE",
        employmentType: ["REGULAR", "CONTRACT", "SOLE_PROPRIETOR", "OTHER"].includes(String(body.employmentType || "")) ? String(body.employmentType) : "REGULAR",
        email: nullableText(body.email),
        defaultDependentCount: Number(body.defaultDependentCount || 0),
        employmentInsuranceEnrolled: body.employmentInsuranceEnrolled !== false,
        payType: body.payType === "HOURLY" ? "HOURLY" : "MONTHLY",
        basePay: Number(body.basePay || 0),
        fixedOvertimeAllowance: Number(body.fixedOvertimeAllowance || 0),
        overtimeHourlyAmount: Number(body.overtimeHourlyAmount || 0),
        bonusEnabled: body.bonusEnabled !== false,
        bonusSchedules: normalizeBonusSchedules(body.bonusSchedules),
        memo: nullableText(body.memo)
      }
    });
    await writeAuditLog(prisma, {
      user: currentUser(c),
      targetType: "EMPLOYEE",
      targetId: employee.id,
      targetLabel: `${employee.employeeNo} ${employee.name}`,
      action: "CREATE",
      after: employee
    });
    return c.json(employee, 201);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return c.json({ message: "同じ社員番号は既に登録されています" }, 409);
    }
    throw error;
  }
});

api.put("/employees/:id", async (c) => {
  const permissionDenied = await requireMenu(c, "PAYROLL_EMPLOYEES", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json();
  const employeeNo = nullableText(body.employeeNo);
  const name = nullableText(body.name);
  if (!employeeNo) return c.json({ message: "社員番号を入力してください" }, 400);
  if (!name) return c.json({ message: "氏名を入力してください" }, 400);

  try {
    const before = await prisma.employee.findUnique({ where: { id: c.req.param("id") } });
    const employee = await prisma.employee.update({
      where: { id: c.req.param("id") },
      data: {
        employeeNo,
        name,
        position: nullableText(body.position),
        department: nullableText(body.department),
        hireDate: nullableText(body.hireDate),
        retirementDate: nullableText(body.retirementDate),
        employmentStatus: ["ACTIVE", "LEAVE", "RETIRED"].includes(String(body.employmentStatus || "")) ? String(body.employmentStatus) : "ACTIVE",
        employmentType: ["REGULAR", "CONTRACT", "SOLE_PROPRIETOR", "OTHER"].includes(String(body.employmentType || "")) ? String(body.employmentType) : "REGULAR",
        email: nullableText(body.email),
        defaultDependentCount: Number(body.defaultDependentCount || 0),
        employmentInsuranceEnrolled: body.employmentInsuranceEnrolled !== false,
        payType: body.payType === "HOURLY" ? "HOURLY" : "MONTHLY",
        basePay: Number(body.basePay || 0),
        fixedOvertimeAllowance: Number(body.fixedOvertimeAllowance || 0),
        overtimeHourlyAmount: Number(body.overtimeHourlyAmount || 0),
        bonusEnabled: body.bonusEnabled !== false,
        bonusSchedules: normalizeBonusSchedules(body.bonusSchedules),
        memo: nullableText(body.memo)
      }
    });
    await writeAuditLog(prisma, {
      user: currentUser(c),
      targetType: "EMPLOYEE",
      targetId: employee.id,
      targetLabel: `${employee.employeeNo} ${employee.name}`,
      action: "UPDATE",
      before,
      after: employee
    });
    return c.json(employee);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return c.json({ message: "同じ社員番号は既に登録されています" }, 409);
    }
    if (error && typeof error === "object" && "code" in error && error.code === "P2025") {
      return c.json({ message: "社員が見つかりません" }, 404);
    }
    throw error;
  }
});

api.delete("/employees/:id", async (c) => {
  const permissionDenied = await requireMenu(c, "PAYROLL_EMPLOYEES", "edit");
  if (permissionDenied) return permissionDenied;

  const before = await prisma.employee.findUniqueOrThrow({ where: { id: c.req.param("id") } });
  const employee = await prisma.employee.update({ where: { id: c.req.param("id") }, data: { isActive: false } });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "EMPLOYEE",
    targetId: employee.id,
    targetLabel: `${employee.employeeNo} ${employee.name}`,
    action: "DELETE",
    before,
    after: employee
  });
  return c.json({ ok: true });
});

api.get("/payrolls", async (c) => {
  const period = c.req.query("period");
  const employeeId = await readableEmployeeId(c, payrollReadMenu(c.req.query("menu")), c.req.query("employeeId"));
  const q = c.req.query("q") || "";
  const isDeleted = deletedFilterFromQuery({
    includeDeleted: c.req.query("includeDeleted"),
    deletedOnly: c.req.query("deletedOnly")
  });
  const payrolls = await prisma.payroll.findMany({
    where: {
      isDeleted,
      period: period || undefined,
      employeeId: employeeId || undefined,
      employee: q ? {
        OR: [
          { name: { contains: q, mode: "insensitive" } },
          { employeeNo: { contains: q, mode: "insensitive" } }
        ]
      } : undefined
    },
    include: { employee: true },
    orderBy: [{ period: "desc" }, { employee: { employeeNo: "asc" } }]
  });
  return c.json(payrolls);
});

api.get("/bonuses", async (c) => {
  const period = c.req.query("period");
  const employeeId = await readableEmployeeId(c, bonusReadMenu(c.req.query("menu")), c.req.query("employeeId"));
  const q = c.req.query("q") || "";
  const isDeleted = deletedFilterFromQuery({
    includeDeleted: c.req.query("includeDeleted"),
    deletedOnly: c.req.query("deletedOnly")
  });
  const bonuses = await prisma.bonus.findMany({
    where: {
      isDeleted,
      period: period || undefined,
      employeeId: employeeId || undefined,
      employee: q ? {
        OR: [
          { name: { contains: q, mode: "insensitive" } },
          { employeeNo: { contains: q, mode: "insensitive" } }
        ]
      } : undefined
    },
    include: { employee: true },
    orderBy: [{ period: "desc" }, { employee: { employeeNo: "asc" } }]
  });
  return c.json(bonuses);
});

api.post("/bonuses", async (c) => {
  const permissionDenied = await requireMenu(c, "BONUS_INPUT", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json();
  const period = String(body.period);
  if (!isPeriod(period)) {
    return c.json({ message: "支給月をYYYY-MM形式で指定してください" }, 400);
  }
  const lock = await payrollLockResult(period, "BONUS");
  if (lock.locked && (body.forceUpdate !== true || !lock.forceUpdateEnabled)) {
    return c.json({
      message: lock.message
    }, 423);
  }

  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: String(body.employeeId) } });
  const { fiscalYear, rates } = await getRatesForPeriod(period);
  const bonusAmount = Math.max(0, Math.round(Number(body.bonusAmount || 0)));
  const incomeTaxAmount = body.incomeTaxAmount == null || String(body.incomeTaxAmount).trim() === ""
    ? null : Number(body.incomeTaxAmount);
  if (incomeTaxAmount !== null && (!Number.isSafeInteger(incomeTaxAmount) || incomeTaxAmount < 0 || incomeTaxAmount > 2147483647)) {
    return c.json({ message: "所得税（手動）は0以上の整数で入力してください" }, 400);
  }
  const incomeTaxRate = Number(body.incomeTaxRate ?? rates.incomeTaxRate);
  const healthInsuranceRate = Number(body.healthInsuranceRate ?? rates.healthInsuranceRate);
  const pensionInsuranceRate = Number(body.pensionInsuranceRate ?? rates.pensionInsuranceRate);
  const childCareSupportRate = Number(body.childCareSupportRate ?? rates.childCareSupportRate);
  const employmentInsuranceRate = Number(body.employmentInsuranceRate ?? rates.employmentInsuranceRate);
  const socialInsuranceEnrolled = body.socialInsuranceEnrolled !== false;
  const employmentInsuranceEnrolled = employee.employmentInsuranceEnrolled !== false;
  const socialInsuranceBaseAmount = body.socialInsuranceBaseAmount ? Number(body.socialInsuranceBaseAmount) : null;
  const bonusYear = Number(period.slice(0, 4)) - (Number(period.slice(5, 7)) < 4 ? 1 : 0);
  const priorBonuses = await prisma.bonus.findMany({
    where: {
      employeeId: employee.id,
      isDeleted: false,
      socialInsuranceEnrolled: true,
      period: { gte: `${bonusYear}-04`, lt: period }
    },
    select: { bonusAmount: true, socialInsuranceBaseAmount: true }
  });
  const priorStandardBonusAmount = priorBonuses.reduce((sum, bonus) => {
    const base = bonus.socialInsuranceBaseAmount && bonus.socialInsuranceBaseAmount > 0
      ? bonus.socialInsuranceBaseAmount : bonus.bonusAmount;
    return sum + Math.floor(Math.max(0, base) / 1000) * 1000;
  }, 0);
  const calculated = calculateBonus({
    bonusAmount,
    incomeTaxAmount: incomeTaxAmount ?? undefined,
    priorStandardBonusAmount,
    incomeTaxRate,
    healthInsuranceRate,
    pensionInsuranceRate,
    childCareSupportRate,
    employmentInsuranceRate,
    socialInsuranceEnrolled,
    employmentInsuranceEnrolled,
    socialInsuranceBaseAmount: socialInsuranceBaseAmount ?? undefined
  });

  const beforeBonus = await prisma.bonus.findUnique({
    where: { employeeId_period: { employeeId: employee.id, period } }
  });
  const bonus = await prisma.bonus.upsert({
    where: { employeeId_period: { employeeId: employee.id, period } },
    update: {
      bonusAmount,
      incomeTaxAmount,
      incomeTaxRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate,
      socialInsuranceEnrolled,
      employmentInsuranceEnrolled,
      socialInsuranceBaseAmount,
      fiscalYear,
      isDeleted: false,
      deletedAt: null,
      ...calculated,
      note: body.note || null
    },
    create: {
      employeeId: employee.id,
      period,
      bonusAmount,
      incomeTaxAmount,
      incomeTaxRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate,
      socialInsuranceEnrolled,
      employmentInsuranceEnrolled,
      socialInsuranceBaseAmount,
      fiscalYear,
      isDeleted: false,
      deletedAt: null,
      ...calculated,
      note: body.note || null
    },
    include: { employee: true }
  });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "BONUS",
    targetId: bonus.id,
    targetLabel: `${period} ${bonus.employee.name}`,
    action: beforeBonus ? beforeBonus.isDeleted ? "RESTORE" : "UPDATE" : "CREATE",
    before: beforeBonus,
    after: bonus
  });
  return c.json(bonus);
});

api.get("/bonuses/:id/pdf", async (c) => {
  try {
    const bonus = await prisma.bonus.findUniqueOrThrow({
      where: { id: c.req.param("id") },
      include: { employee: true }
    });
    if (bonus.isDeleted) {
      return c.json({ message: "削除済みの賞与明細は出力できません" }, 404);
    }
    if (!await canAccessEmployee(c, "BONUS_SLIP", bonus.employeeId)) {
      return c.json({ message: "権限がありません" }, 403);
    }
    const pdf = await createBonusPdf(toBonusPdfInput(bonus));
    const employeeName = safeFilePart(bonus.employee.name);
    const fileName = `賞与明細_${periodForFile(bonus.period)}_${employeeName}.pdf`;
    const fallbackFileName = `bonus-${periodForFile(bonus.period)}-${safeFilePart(bonus.employee.employeeNo)}.pdf`;

    return new Response(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": attachmentDisposition(fileName, fallbackFileName)
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Bonus PDF download failed";
    return c.json({ message }, 500);
  }
});

api.delete("/bonuses/:id", async (c) => {
  const bonus = await prisma.bonus.findUniqueOrThrow({
    where: { id: c.req.param("id") },
    select: { id: true, employeeId: true }
  });
  if (!await canEditEmployeeData(c, "BONUS_INPUT", bonus.employeeId)) {
    return c.json({ message: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093" }, 403);
  }
  const before = await prisma.bonus.findUniqueOrThrow({ where: { id: bonus.id }, include: { employee: true } });
  const deleted = await prisma.bonus.update({ where: { id: bonus.id }, data: { isDeleted: true, deletedAt: new Date() }, include: { employee: true } });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "BONUS",
    targetId: deleted.id,
    targetLabel: `${deleted.period} ${deleted.employee.name}`,
    action: "DELETE",
    before,
    after: deleted
  });
  return c.json({ ok: true });
});

api.post("/bonuses/:id/restore", async (c) => {
  const bonus = await prisma.bonus.findUniqueOrThrow({
    where: { id: c.req.param("id") },
    select: { id: true, employeeId: true }
  });
  if (!await canEditEmployeeData(c, "BONUS_INPUT", bonus.employeeId)) {
    return c.json({ message: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093" }, 403);
  }
  const restored = await prisma.bonus.update({
    where: { id: bonus.id },
    data: { isDeleted: false, deletedAt: null },
    include: { employee: true }
  });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "BONUS",
    targetId: restored.id,
    targetLabel: `${restored.period} ${restored.employee.name}`,
    action: "RESTORE",
    before: bonus,
    after: restored
  });
  return c.json(restored);
});

api.get("/payrolls/latest-template", async (c) => {
  const permissionDenied = await requireMenu(c, "PAYROLL_INPUT", "edit");
  if (permissionDenied) return permissionDenied;

  const employeeId = c.req.query("employeeId") || "";
  const beforePeriod = c.req.query("beforePeriod") || "";

  if (!employeeId) return c.json({ message: "社員を指定してください" }, 400);
  if (!isPeriod(beforePeriod)) return c.json({ message: "対象月をYYYY-MM形式で指定してください" }, 400);

  const payroll = await prisma.payroll.findFirst({
    where: {
      isDeleted: false,
      employeeId,
      period: { lt: beforePeriod }
    },
    include: { employee: true },
    orderBy: { period: "desc" }
  });

  if (!payroll) {
    return c.json({ message: "利用できる過去の給与入力がありません" }, 404);
  }
  return c.json(payroll);
});

api.get("/payrolls/csv-range", async (c) => {
  const bonusOnly = c.req.query("kind") === "bonus";
  const includeBonus = bonusOnly || c.req.query("includeBonus") === "true";
  if (!bonusOnly) {
    const denied = await requireMenu(c, "PAYSLIP", "view");
    if (denied) return denied;
    if (!(await menuPermission(c, "PAYSLIP")).canViewAll) return c.json({ message: "権限がありません" }, 403);
  }
  if (includeBonus) {
    const denied = await requireMenu(c, "BONUS_SLIP", "view");
    if (denied) return denied;
    if (!(await menuPermission(c, "BONUS_SLIP")).canViewAll) return c.json({ message: "権限がありません" }, 403);
  }
  let range: ReturnType<typeof statementRange>;
  try {
    range = statementRange(c.req.query());
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : "出力期間を確認してください" }, 400);
  }
  const [payrolls, bonuses] = await Promise.all([
    bonusOnly ? Promise.resolve([]) : prisma.payroll.findMany({
      where: range.where,
      include: { employee: true },
      orderBy: [{ period: "asc" }, { employee: { employeeNo: "asc" } }]
    }),
    includeBonus ? prisma.bonus.findMany({
      where: range.where,
      include: { employee: true },
      orderBy: [{ period: "asc" }, { employee: { employeeNo: "asc" } }]
    }) : Promise.resolve([])
  ]);
  if (!payrolls.length && !bonuses.length) return c.json({ message: "指定範囲の保存済みデータがありません" }, 404);
  const prefix = bonusOnly ? "賞与" : includeBonus ? "給与賞与" : "給与";
  const fileName = `${prefix}_${periodForFile(range.startPeriod)}_${periodForFile(range.endPeriod)}.csv`;
  return new Response(statementCsv({ payrolls, bonuses, includeBonus, bonusOnly }), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": attachmentDisposition(fileName, `statements-${range.startPeriod}-${range.endPeriod}.csv`)
    }
  });
});

api.get("/payrolls/pdf-range", async (c) => {
  try {
    const startPeriod = c.req.query("startPeriod") || "";
    const endPeriod = c.req.query("endPeriod") || "";
    const employeeId = c.req.query("employeeId") || "";
    const q = c.req.query("q") || "";
    const mode = c.req.query("mode") === "single" ? "single" : "zip";
    const includeBonus = c.req.query("includeBonus") === "true";
    const payslipPermission = await menuPermission(c, "PAYSLIP");
    const bonusPermission = await menuPermission(c, "BONUS_SLIP");
    if (!payslipPermission.canView || !payslipPermission.canViewAll || (includeBonus && (!bonusPermission.canView || !bonusPermission.canViewAll))) {
      return c.json({ message: "権限がありません" }, 403);
    }

    let range: ReturnType<typeof statementRange>;
    try {
      range = statementRange({ startPeriod, endPeriod, employeeId, q });
    } catch (error) {
      return c.json({ message: error instanceof Error ? error.message : "出力期間を確認してください" }, 400);
    }

    const payrolls = await prisma.payroll.findMany({
      where: range.where,
      include: { employee: true },
      orderBy: [{ period: "asc" }, { employee: { employeeNo: "asc" } }]
    });

    const bonuses = includeBonus ? await prisma.bonus.findMany({
      where: range.where,
      include: { employee: true },
      orderBy: [{ period: "asc" }, { employee: { employeeNo: "asc" } }]
    }) : [];

    if (!payrolls.length && !bonuses.length) {
      return c.json({ message: includeBonus ? "指定範囲の保存済み給与・賞与がありません" : "指定範囲の保存済み給与がありません" }, 404);
    }

    const filePrefix = includeBonus ? "給与賞与明細" : "給与明細";
    const fallbackPrefix = includeBonus ? "payroll-bonus-statements" : "payslips";

    if (mode === "single") {
      const merged = await PDFDocument.create();
      for (const payroll of payrolls) {
        const pdf = await createPayslipPdf(toPayslipPdfInput(payroll));
        const source = await PDFDocument.load(pdf);
        const pages = await merged.copyPages(source, source.getPageIndices());
        pages.forEach((page) => merged.addPage(page));
      }
      for (const bonus of bonuses) {
        const pdf = await createBonusPdf(toBonusPdfInput(bonus));
        const source = await PDFDocument.load(pdf);
        const pages = await merged.copyPages(source, source.getPageIndices());
        pages.forEach((page) => merged.addPage(page));
      }
      const mergedPdf = await merged.save();
      const fileName = `${filePrefix}_${periodForFile(startPeriod)}_${periodForFile(endPeriod)}.pdf`;
      const fallbackFileName = `${fallbackPrefix}-${periodForFile(startPeriod)}-${periodForFile(endPeriod)}.pdf`;

      return new Response(new Uint8Array(mergedPdf), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": attachmentDisposition(fileName, fallbackFileName)
        }
      });
    }

    const zip = new JSZip();
    for (const payroll of payrolls) {
      const pdf = await createPayslipPdf(toPayslipPdfInput(payroll));
      const employeeName = safeFilePart(payroll.employee.name);
      zip.file(`${periodForFile(payroll.period)}/給与明細_${periodForFile(payroll.period)}_${employeeName}.pdf`, pdf);
    }
    for (const bonus of bonuses) {
      const pdf = await createBonusPdf(toBonusPdfInput(bonus));
      const employeeName = safeFilePart(bonus.employee.name);
      zip.file(`${periodForFile(bonus.period)}/賞与明細_${periodForFile(bonus.period)}_${employeeName}.pdf`, pdf);
    }

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    const fileName = `${filePrefix}_${periodForFile(startPeriod)}_${periodForFile(endPeriod)}.zip`;
    const fallbackFileName = `${fallbackPrefix}-${periodForFile(startPeriod)}-${periodForFile(endPeriod)}.zip`;

    return new Response(new Uint8Array(zipBuffer), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": attachmentDisposition(fileName, fallbackFileName)
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF range download failed";
    return c.json({ message }, 500);
  }
});

api.post("/payrolls", async (c) => {
  const permissionDenied = await requireMenu(c, "PAYROLL_INPUT", "edit");
  if (permissionDenied) return permissionDenied;

  const body = await c.req.json();
  const period = String(body.period);
  if (!isPeriod(period)) {
    return c.json({ message: "支給月をYYYY-MM形式で指定してください" }, 400);
  }
  const lock = await payrollLockResult(period, "PAYROLL");
  if (lock.locked && (body.forceUpdate !== true || !lock.forceUpdateEnabled)) {
    return c.json({
      message: lock.message
    }, 423);
  }
  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: String(body.employeeId) } });
  const { fiscalYear, rates } = await getRatesForPeriod(period);
  const overtimeRate = Number(body.overtimeRate ?? rates.overtimeRate);
  const incomeTaxRate = Number(body.incomeTaxRate ?? rates.incomeTaxRate);
  const healthInsuranceRate = Number(body.healthInsuranceRate ?? rates.healthInsuranceRate);
  const pensionInsuranceRate = Number(body.pensionInsuranceRate ?? rates.pensionInsuranceRate);
  const childCareSupportRate = Number(body.childCareSupportRate ?? rates.childCareSupportRate);
  const socialInsuranceRate = healthInsuranceRate + pensionInsuranceRate + childCareSupportRate;
  const employmentInsuranceRate = Number(body.employmentInsuranceRate ?? rates.employmentInsuranceRate);
  const workHours = Number(body.workHours || 0);
  const overtimeHours = Number(body.overtimeHours || 0);
  const allowance = Number(body.allowance || 0);
  const fixedDeduction = Number(body.fixedDeduction || 0);
  const fixedDeductionLabel = nullableText(body.fixedDeductionLabel);
  const residentTax = Number(body.residentTax || 0);
  const dormitoryFee = Number(body.dormitoryFee || 0);
  const dependentCount = Math.max(0, Math.trunc(numberOrDefault(body.dependentCount, employee.defaultDependentCount ?? 0)));
  const socialInsuranceEnrolled = body.socialInsuranceEnrolled !== false;
  const employmentInsuranceEnrolled = employee.employmentInsuranceEnrolled !== false;
  const socialInsuranceBaseAmount = body.socialInsuranceBaseAmount ? Number(body.socialInsuranceBaseAmount) : null;
  const preliminary = calculatePayroll({
    payType: employee.payType,
    basePay: employee.basePay,
    workHours,
    overtimeHours,
    allowance,
    fixedOvertimeAllowance: employee.fixedOvertimeAllowance,
    overtimeHourlyAmount: employee.overtimeHourlyAmount,
    fixedDeduction,
    overtimeRate,
    incomeTaxRate,
    healthInsuranceRate,
    pensionInsuranceRate,
    childCareSupportRate,
    employmentInsuranceRate,
    socialInsuranceEnrolled,
    employmentInsuranceEnrolled,
    socialInsuranceBaseAmount: socialInsuranceBaseAmount ?? undefined,
    residentTax,
    dormitoryFee
  });
  const taxableIncome = Math.max(preliminary.grossPay - preliminary.socialInsurance - preliminary.employmentInsurance, 0);
  const tableIncomeTax = await findIncomeTaxAmount({ fiscalYear, dependentCount, taxableIncome });
  if (tableIncomeTax.hasFiscalYearTable && tableIncomeTax.taxAmount === undefined) {
    return c.json({
      message: `${fiscalYear}年度の所得税表に、扶養人数${dependentCount}名・課税対象額${taxableIncome}円の行が見つかりません。所得税表CSVを確認してください。`
    }, 400);
  }
  const calculated = calculatePayroll({
    payType: employee.payType,
    basePay: employee.basePay,
    workHours,
    overtimeHours,
    allowance,
    fixedOvertimeAllowance: employee.fixedOvertimeAllowance,
    overtimeHourlyAmount: employee.overtimeHourlyAmount,
    fixedDeduction,
    overtimeRate,
    incomeTaxRate,
    healthInsuranceRate,
    pensionInsuranceRate,
    childCareSupportRate,
    employmentInsuranceRate,
    incomeTaxAmount: tableIncomeTax.taxAmount,
    socialInsuranceEnrolled,
    employmentInsuranceEnrolled,
    socialInsuranceBaseAmount: socialInsuranceBaseAmount ?? undefined,
    residentTax,
    dormitoryFee
  });

  const beforePayroll = await prisma.payroll.findUnique({
    where: { employeeId_period: { employeeId: employee.id, period } }
  });
  const payroll = await prisma.payroll.upsert({
    where: { employeeId_period: { employeeId: employee.id, period } },
    update: {
      workDays: Number(body.workDays || 0),
      workHours,
      overtimeHours,
      allowance,
      fixedDeduction,
      fixedDeductionLabel,
      overtimeHourlyAmount: employee.overtimeHourlyAmount,
      overtimeRate,
      incomeTaxRate,
      socialInsuranceRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate,
      socialInsuranceEnrolled,
      employmentInsuranceEnrolled,
      socialInsuranceBaseAmount,
      fiscalYear,
      dependentCount,
      taxableIncome,
      isDeleted: false,
      deletedAt: null,
      ...calculated,
      note: body.note || null
    },
    create: {
      employeeId: employee.id,
      period,
      workDays: Number(body.workDays || 0),
      workHours,
      overtimeHours,
      allowance,
      fixedDeduction,
      fixedDeductionLabel,
      overtimeHourlyAmount: employee.overtimeHourlyAmount,
      overtimeRate,
      incomeTaxRate,
      socialInsuranceRate,
      healthInsuranceRate,
      pensionInsuranceRate,
      childCareSupportRate,
      employmentInsuranceRate,
      socialInsuranceEnrolled,
      employmentInsuranceEnrolled,
      socialInsuranceBaseAmount,
      fiscalYear,
      dependentCount,
      taxableIncome,
      isDeleted: false,
      deletedAt: null,
      ...calculated,
      note: body.note || null
    },
    include: { employee: true }
  });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "PAYROLL",
    targetId: payroll.id,
    targetLabel: `${period} ${payroll.employee.name}`,
    action: beforePayroll ? beforePayroll.isDeleted ? "RESTORE" : "UPDATE" : "CREATE",
    before: beforePayroll,
    after: payroll
  });
  return c.json(payroll);
});

api.get("/payrolls/:id/pdf", async (c) => {
  try {
    const payroll = await prisma.payroll.findUniqueOrThrow({
      where: { id: c.req.param("id") },
      include: { employee: true }
    });
    if (payroll.isDeleted) {
      return c.json({ message: "削除済みの給与明細は出力できません" }, 404);
    }
    if (!await canAccessEmployee(c, "PAYSLIP", payroll.employeeId)) {
      return c.json({ message: "権限がありません" }, 403);
    }
    const pdf = await createPayslipPdf(toPayslipPdfInput(payroll));
    const employeeName = safeFilePart(payroll.employee.name);
    const fileName = `給与明細_${periodForFile(payroll.period)}_${employeeName}.pdf`;
    const fallbackFileName = `payslip-${periodForFile(payroll.period)}-${safeFilePart(payroll.employee.employeeNo)}.pdf`;

    return new Response(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": attachmentDisposition(fileName, fallbackFileName)
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF download failed";
    return c.json({ message }, 500);
  }
});

api.delete("/payrolls/:id", async (c) => {
  const payroll = await prisma.payroll.findUniqueOrThrow({
    where: { id: c.req.param("id") },
    select: { id: true, employeeId: true }
  });
  if (!await canEditEmployeeData(c, "PAYROLL_INPUT", payroll.employeeId)) {
    return c.json({ message: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093" }, 403);
  }
  const before = await prisma.payroll.findUniqueOrThrow({ where: { id: payroll.id }, include: { employee: true } });
  const deleted = await prisma.payroll.update({ where: { id: payroll.id }, data: { isDeleted: true, deletedAt: new Date() }, include: { employee: true } });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "PAYROLL",
    targetId: deleted.id,
    targetLabel: `${deleted.period} ${deleted.employee.name}`,
    action: "DELETE",
    before,
    after: deleted
  });
  return c.json({ ok: true });
});

api.post("/payrolls/:id/restore", async (c) => {
  const payroll = await prisma.payroll.findUniqueOrThrow({
    where: { id: c.req.param("id") },
    select: { id: true, employeeId: true }
  });
  if (!await canEditEmployeeData(c, "PAYROLL_INPUT", payroll.employeeId)) {
    return c.json({ message: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093" }, 403);
  }
  const restored = await prisma.payroll.update({
    where: { id: payroll.id },
    data: { isDeleted: false, deletedAt: null },
    include: { employee: true }
  });
  await writeAuditLog(prisma, {
    user: currentUser(c),
    targetType: "PAYROLL",
    targetId: restored.id,
    targetLabel: `${restored.period} ${restored.employee.name}`,
    action: "RESTORE",
    before: payroll,
    after: restored
  });
  return c.json(restored);
});

api.post("/payrolls/:id/email", async (c) => {
  const permissionDenied = await requireMenu(c, "PAYROLL_INPUT", "edit");
  if (permissionDenied) return permissionDenied;

  try {
    const payroll = await prisma.payroll.findUniqueOrThrow({
      where: { id: c.req.param("id") },
      include: { employee: true }
    });

    if (payroll.isDeleted) {
      return c.json({ message: "削除済みの給与明細はメール送信できません" }, 404);
    }

    if (!payroll.employee.email) {
      return c.json({ message: "社員メールアドレスが未設定です" }, 400);
    }

    const pdf = await createPayslipPdf(toPayslipPdfInput(payroll));

    await sendPayslipMail({
      to: payroll.employee.email,
      employeeName: payroll.employee.name,
      period: payroll.period,
      pdf
    });

    const updated = await prisma.payroll.update({
      where: { id: payroll.id },
      data: { emailedAt: new Date() },
      include: { employee: true }
    });
    return c.json(updated);
  } catch (error) {
    const message = error instanceof Error ? error.message : "メール送信に失敗しました";
    return c.json({ message }, 500);
  }
});

app.route("/api", api);
app.use("/assets/*", serveStatic({ root: "./dist" }));
app.use("/logo_rcloud.png", serveStatic({ path: "./dist/logo_rcloud.png" }));
app.use("/favicon.ico", serveStatic({ path: "./dist/favicon.ico" }));
app.use("/favicon.png", serveStatic({ path: "./dist/favicon.png" }));
app.use("*", serveStatic({ path: "./dist/index.html" }));

serve({
  fetch: app.fetch,
  port: Number(process.env.PORT || 3000),
  hostname: "0.0.0.0"
});
