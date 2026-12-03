import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { statementRange, statementCsv, type PayrollCsvInput, type BonusCsvInput } from "./statementExport.js";

const employee = { employeeNo: "E001", name: 'テスト,"社員"', payType: "MONTHLY" as const };
const payroll: PayrollCsvInput = {
  period: "2026-06", employee, dependentCount: 0, socialInsuranceEnrolled: true,
  socialInsuranceBaseAmount: 0, taxableIncome: 0, incomeTax: 0, healthInsurance: 10000,
  pensionInsurance: 20000, childCareSupport: 0, socialInsurance: 30000,
  employmentInsuranceEnrolled: true, employmentInsurance: 1000, residentTax: 0,
  dormitoryFee: 0, fixedOvertimeAllowance: 0, overtimeHourlyAmount: 0,
  grossPay: 300000, totalDeduction: 31000, netPay: 269000, emailedAt: null
};
const bonus: BonusCsvInput = {
  period: "2026-11", employee, bonusAmount: 500000, socialInsuranceEnrolled: true,
  socialInsuranceBaseAmount: null, taxableIncome: 450000, incomeTax: 10000,
  healthInsurance: 20000, pensionInsurance: 30000, childCareSupport: 0,
  socialInsurance: 50000, employmentInsuranceEnrolled: true, employmentInsurance: 2000,
  totalDeduction: 62000, netPay: 438000, note: "テスト\n備考"
};

describe("statement exports", () => {
  it("uses inclusive range bounds and the same employee search while excluding deleted records", () => {
    const range = statementRange({ startPeriod: "2026-06", endPeriod: "2026-11", q: "E001" });
    assert.deepEqual(range.where.period, { gte: "2026-06", lte: "2026-11" });
    assert.equal(range.where.isDeleted, false);
    assert.equal(range.where.employee?.OR[1].employeeNo?.contains, "E001");
    assert.throws(() => statementRange({ startPeriod: "2026-12", endPeriod: "2026-06" }), /開始月/);
    assert.throws(() => statementRange({ startPeriod: "2026-13", endPeriod: "2026-11" }), /YYYY-MM/);
  });

  it("combines payroll and bonus in one CSV with a type column when bonus is included", () => {
    const csv = statementCsv({ payrolls: [payroll], bonuses: [bonus], includeBonus: true });
    assert.ok(csv.startsWith('\ufeff"明細区分"'));
    assert.ok(csv.includes('"給与","2026-06"'));
    assert.ok(csv.includes('"賞与","2026-11"'));
    assert.ok(csv.includes('"テスト,""社員"""'));
    assert.ok(csv.includes('"テスト\n備考"'));
    assert.ok(csv.includes('"賞与額"'));
  });

  it("keeps payroll-only and bonus-only exports independent", () => {
    const salaryCsv = statementCsv({ payrolls: [payroll], bonuses: [bonus] });
    assert.ok(salaryCsv.includes('"2026-06"'));
    assert.ok(!salaryCsv.includes('"2026-11"'));
    const bonusCsv = statementCsv({ payrolls: [payroll], bonuses: [bonus], bonusOnly: true });
    assert.ok(bonusCsv.includes('"賞与所得税"'));
    assert.ok(bonusCsv.includes('"2026-11"'));
    assert.ok(!bonusCsv.includes('"2026-06"'));
  });
});
