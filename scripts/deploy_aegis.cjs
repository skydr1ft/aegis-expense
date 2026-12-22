const { ethers } = require("hardhat");
require("dotenv").config();

async function main() {
  const privateKey = process.env.BSC_TESTNET_PRIVATE_KEY;
  if (!privateKey) {
    console.error("HATA: BSC_TESTNET_PRIVATE_KEY bulunamadı! .env dosyasını kontrol et.");
    process.exit(1);
  }

  const wallet = new ethers.Wallet(privateKey);
  console.log(`Deployer adresi: ${wallet.address}`);

  const TOKEN_ADDRESS = "0xbD875FBC6048461f703691793049Da082CeF9e78";

  console.log("Kontrat deploy ediliyor (Saf Script Modu)...");
  
  // Kontratı doğrudan deploy et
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
