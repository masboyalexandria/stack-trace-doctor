// fetch-prices.cjs — fetch live prices for the top radar protocols.
// Uses axios for the HTTP calls; run `npm install` in this folder first.
const axios = require('axios');

async function main() {
  const { data } = await axios.get('https://api.coingecko.com/api/v3/ping');
  console.log('CoinGecko says:', data.gecko_says);
}

main();
