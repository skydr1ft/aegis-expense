import { ethers } from "ethers";
import * as dotenv from "dotenv";

dotenv.config();

async function main() {
  const privateKey = process.env.BSC_TESTNET_PRIVATE_KEY;
  if (!privateKey) {
    throw new Error("BSC_TESTNET_PRIVATE_KEY bulunamadı! Lütfen .env dosyasını kontrol et.");
  }

  const provider = new ethers.JsonRpcProvider(process.env.BSC_TESTNET_RPC_URL ?? 'https://data-seed-prebsc-1-s1.binance.org:8545');
  const wallet = new ethers.Wallet(privateKey, provider);

  console.log(`Deployer adresi: ${wallet.address}`);

  // Hardhat artifacts klasöründeki AegisExpense.json'ı kullanarak deploy işlemi yapıyoruz.
  // Bu yöntem, Hardhat plugin sistemine bağımlı kalmadan en saf yöntemdir.
  
  const artifactPath = "artifacts/contracts/AegisExpense.json";
  const fs = (await import('fs')).promises;
  const artifact = JSON.parse(await fs.readFile(artifactPath, 'utf8'));

  const TOKEN_ADDRESS = "0xbD875FBC6048461f703691793049Da082CeF9e78";

  console.log("Kontrat deploy ediliyor...");

  const factory = new ethers.ContractFactory(artifact.abi, [TOKEN_ADDRESS], wallet);
  const contract = await factory.deploy();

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