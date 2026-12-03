import type { Bonus, Employee, Payroll } from "@prisma/client";

export function statementRange(input: { startPeriod?: string; endPeriod?: string; employeeId?: string; q?: string }) {
  const startPeriod = input.startPeriod || "";
  const endPeriod = input.endPeriod || "";
  const periodPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
  if (!periodPattern.test(startPeriod) || !periodPattern.test(endPeriod)) throw new Error("開始月と終了月をYYYY-MM形式で指定してください");
  if (startPeriod > endPeriod) throw new Error("開始月は終了月以前を指定してください");
  const q = input.q || "";
  return {
    startPeriod,
    endPeriod,
    where: {
      isDeleted: false,
      period: { gte: startPeriod, lte: endPeriod },
      employeeId: input.employeeId || undefined,
      employee: q ? { OR: [
        { name: { contains: q, mode: "insensitive" as const } },
        { employeeNo: { contains: q, mode: "insensitive" as const } }
      ] } : undefined
    }
  };
}

type CsvEmployee = { employee: Pick<Employee, "employeeNo" | "name" | "payType"> };
type CommonFields = "period" | "incomeTax" | "healthInsurance" | "pensionInsurance" | "childCareSupport" |
  "socialInsurance" | "employmentInsurance" | "employmentInsuranceEnrolled" | "totalDeduction" | "netPay" |
  "socialInsuranceEnrolled" | "socialInsuranceBaseAmount" | "taxableIncome";
export type PayrollCsvInput = Pick<Payroll, CommonFields | "dependentCount" | "residentTax" | "dormitoryFee" |
  "fixedOvertimeAllowance" | "overtimeHourlyAmount" | "grossPay" | "emailedAt"> & CsvEmployee;
export type BonusCsvInput = Pick<Bonus, CommonFields | "bonusAmount" | "note"> & CsvEmployee;
type CsvCell = string | number | null | undefined;

const payrollHeader = ["支給月", "社員番号", "氏名", "給与区分", "扶養人数", "社会保険加入", "社会保険適用金額", "課税対象額", "所得税", "健康・介護保険", "厚生年金保険", "子ども・子育て支援金", "社会保険合計", "雇用保険適用", "雇用保険", "住民税", "寮使用料", "固定残業手当", "残業1時間単価", "総支給額", "控除合計", "差引支給額", "メール送信日時"];
const bonusHeader = ["支給月", "社員番号", "氏名", "賞与額", "課税対象額", "賞与所得税", "健康・介護保険", "厚生年金保険", "子ども・子育て支援金", "社会保険合計", "雇用保険適用", "雇用保険", "控除合計", "差引支給額", "備考"];

function commonCells(record: PayrollCsvInput | BonusCsvInput): Record<string, CsvCell> {
  return {
    支給月: record.period,
    社員番号: record.employee.employeeNo,
    氏名: record.employee.name,
    社会保険加入: record.socialInsuranceEnrolled ? "加入" : "未加入",
    社会保険適用金額: record.socialInsuranceBaseAmount ?? "",
    課税対象額: record.taxableIncome ?? "",
    所得税: record.incomeTax,
    賞与所得税: record.incomeTax,
    "健康・介護保険": record.healthInsurance,
    厚生年金保険: record.pensionInsurance,
    "子ども・子育て支援金": record.childCareSupport,
    社会保険合計: record.socialInsurance,
    雇用保険適用: record.employmentInsuranceEnrolled ? "適用" : "対象外",
    雇用保険: record.employmentInsurance,
    控除合計: record.totalDeduction,
    差引支給額: record.netPay
  };
}

export function statementCsv(input: { payrolls?: PayrollCsvInput[]; bonuses?: BonusCsvInput[]; includeBonus?: boolean; bonusOnly?: boolean }) {
  const header = input.bonusOnly ? bonusHeader : input.includeBonus ? ["明細区分", ...payrollHeader, "賞与額", "備考"] : payrollHeader;
  const rows: Array<Record<string, CsvCell>> = [];
  if (!input.bonusOnly) {
    for (const record of input.payrolls || []) rows.push({
      ...commonCells(record),
      明細区分: "給与",
      給与区分: record.employee.payType === "MONTHLY" ? "月給" : "時給",
      扶養人数: record.dependentCount,
      住民税: record.residentTax,
      寮使用料: record.dormitoryFee,
      固定残業手当: record.fixedOvertimeAllowance,
      残業1時間単価: record.overtimeHourlyAmount,
      総支給額: record.grossPay,
      メール送信日時: record.emailedAt?.toISOString() || ""
    });
  }
  if (input.bonusOnly || input.includeBonus) {
    for (const record of input.bonuses || []) rows.push({
      ...commonCells(record), 明細区分: "賞与", 賞与額: record.bonusAmount, 総支給額: record.bonusAmount, 備考: record.note || ""
    });
  }
  const escapeCell = (cell: CsvCell) => {
    let value = String(cell ?? "");
    if (typeof cell === "string" && /^[\t\r\n ]*[=+\-@]/.test(value)) value = `'${value}`;
    return `"${value.replaceAll('"', '""')}"`;
  };
  return "\ufeff" + [header.map(escapeCell).join(","), ...rows.map(row => header.map(column => escapeCell(row[column])).join(","))].join("\r\n");
}
