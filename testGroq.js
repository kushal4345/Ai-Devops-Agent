require('dotenv').config();
const { ChatGroq } = require("@langchain/groq");

async function test() {
  try {
    console.log("Testing Groq connection...");
    const model = new ChatGroq({ 
      model: "qwen/qwen3.8-27b", 
      temperature: 0.2 
    });
    const res = await model.invoke("Reply with exactly: 'API IS WORKING!'");
    console.log("Response:", res.content);
  } catch (err) {
    console.error("Error:", err.message);
  }
}
test();
