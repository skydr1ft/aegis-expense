import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

export default buildModule('RiskAddModule', (m) => {
  const riskAdd = m.contract('RiskAdd');

  return { riskAdd };
});
