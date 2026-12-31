const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
require('dotenv').config();

const authRoutes = require('./routes/auth');
const githubRoutes = require('./routes/github');
const jobRoutes = require('./routes/jobs');
const mcpRouter = require('./mcp/mcpRouter');

const app = express();

// Trust first reverse proxy hop (Render / Vercel / Nginx) so req.ip and express-rate-limit read X-Forwarded-For safely
app.set('trust proxy', 1);

// Normalize FRONTEND_URL (+ optional MCP_ALLOWED_ORIGINS), supports comma-separated origins & strips trailing slashes
const parseAllowedOrigins = () => {
    const raw = [process.env.FRONTEND_URL || 'http://localhost:3000', process.env.MCP_ALLOWED_ORIGINS || '']
        .filter(Boolean)
        .join(',');
    return raw
        .split(',')
        .map((u) => u.trim().replace(/\/+$/, ''))
        .filter(Boolean);
};

// Middlewares
app.use(cors({
    origin: (requestOrigin, callback) => {
        const allowed = parseAllowedOrigins();
        if (!requestOrigin) return callback(null, true);
        const normalizedReq = requestOrigin.replace(/\/+$/, '');
        if (allowed.includes(normalizedReq)) {
            return callback(null, normalizedReq);
        }
        return callback(null, false);
    },
    credentials: true, // Allow cookies to be sent
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/github', githubRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/mcp', mcpRouter);

// Basic health check route
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'OK', message: 'AI DevOps Agent Server is healthy' });
});

// Global error handling middleware
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({ error: 'Internal Server Error' });
});

module.exports = app;