const { PrismaClient } = require('@prisma/client');

const basePrisma = new PrismaClient();

// Retry once on transient Neon cold-start / P1001 connection errors
const prisma = basePrisma.$extends({
  query: {
    async $allOperations({ args, query }) {
      try {
        return await query(args);
      } catch (err) {
        if (err?.name === 'PrismaClientInitializationError' || err?.code === 'P1001') {
          await basePrisma.$connect();
          return await query(args);
        }
        throw err;
      }
    },
  },
});

module.exports = prisma;
