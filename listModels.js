require('dotenv').config();
const axios = require('axios');

async function getModels() {
  try {
    const res = await axios.get('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` }
    });
    console.log(res.data.data.map(m => m.id));
  } catch (err) {
    console.error(err.message);
  }
}
getModels();
