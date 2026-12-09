"use strict";
const { VACATION_PAY_MODES, getFixedSalaryVacationMode } = require("../../helpers/vacationPayMode");

const original = process.env.FIXED_SALARY_VACATION_MODE;
afterAll(() => {
  if (original === undefined) delete process.env.FIXED_SALARY_VACATION_MODE;
  else process.env.FIXED_SALARY_VACATION_MODE = original;
});

describe("getFixedSalaryVacationMode", () => {
  it("usa el modo de ley si la variable falta o está vacía", () => {
    delete process.env.FIXED_SALARY_VACATION_MODE;
    expect(getFixedSalaryVacationMode()).toBe(VACATION_PAY_MODES.LEGAL);

    process.env.FIXED_SALARY_VACATION_MODE = "";
    expect(getFixedSalaryVacationMode()).toBe(VACATION_PAY_MODES.LEGAL);
  });

  it("respeta same_salary y legal", () => {
    process.env.FIXED_SALARY_VACATION_MODE = "same_salary";
    expect(getFixedSalaryVacationMode()).toBe("same_salary");

    process.env.FIXED_SALARY_VACATION_MODE = "legal";
    expect(getFixedSalaryVacationMode()).toBe("legal");
  });

  it("con un valor desconocido usa el modo de ley y avisa una sola vez", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env.FIXED_SALARY_VACATION_MODE = "mismo_sueldo";

    expect(getFixedSalaryVacationMode()).toBe(VACATION_PAY_MODES.LEGAL);
    expect(getFixedSalaryVacationMode()).toBe(VACATION_PAY_MODES.LEGAL);
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockRestore();
  });
});
