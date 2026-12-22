import { ethers } from "hardhat";
import * as dotenv from "dotenv";

dotenv.config();

async function main() {
  const privateKey = process.env.BSC_TESTNET_PRIVATE_KEY;
  if (!privateKey) {
    throw new Error("BSC_TESTNET_PRIVATE_KEY bulunamadı! Lütfen .env dosyasını kontrol et.");
  }

  const wallet = new ethers.Wallet(privateKey);
  console.log(`Deployer adresi: ${wallet.address}`);

  const TOKEN_ADDRESS = "0xbD875FBC6048461f703691793049Da082CeF9e78";

  console.log("Kontrat deploy ediliyor...");

  const AegisExpense = await ethers.getContractFactory("AegisExpense");
  const contract = await AegisExpense.deploy(TOKEN_ADDRESS);

  await contract.waitForDeployment();

  const address = await contract.getAddress();
  console.log(`\n***********************************************`);
  console.log(`AegisExpense başarıyla deploy edildi: ${address}`);
  console.log(`***********************************************`);
  console.log(`Lütfen bu adresi kopyala ve .env dosyasındaki VITE_AEGIS_ADDRESS kısmına yapıştır.`);
}

main().catch((error) => {
  console.error("Hata oluştu:", error);
  process.exit(1);
});
