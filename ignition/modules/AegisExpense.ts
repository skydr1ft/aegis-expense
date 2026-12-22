import { DeployFunction } from "@nomicfoundation/hardhat-ignition/modules";

const TOKEN_ADDRESS = "0xbD875FBC6048461f703691793049Da082CeF9e78";

export const AegisExpenseModule = DeployFunction.create("AegisExpenseModule", (runtime) => {
  const aegisExpense = runtime.deployContract("AegisExpense", [TOKEN_ADDRESS]);

  return {
    aegisExpense: aegisExpense.target,
    token: TOKEN_ADDRESS,
  };
});
