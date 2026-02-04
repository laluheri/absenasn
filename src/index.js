const cluster = require('cluster');
const os = require('os');
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const numCPUs = os.cpus().length;

if (cluster.isMaster) {
    console.log(`Master ${process.pid} is running`);

    // Fork workers.
    for (let i = 0; i < numCPUs; i++) {
        cluster.fork();
    }

    cluster.on('exit', (worker, code, signal) => {
        console.log(`Worker ${worker.process.pid} died. Spawning a new one...`);
        cluster.fork();
    });
} else {
    const AttendanceController = require('./controllers/AttendanceController');
    const app = express();
    const PORT = process.env.PORT || 3000;

    // Performance Middleware
    app.use(compression()); // Gzip compression
    app.use(cors());
    app.use(bodyParser.json({ limit: '1mb' }));
    app.use(bodyParser.urlencoded({ extended: true }));

    // Rate Limiting: 100 requests per 15 minutes per IP
    const limiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 100,
        message: { status: 'error', message: 'Too many requests, please try again later.' }
    });
    app.use('/api/', limiter);

    // Health Check
    app.get('/health', (req, res) => {
        res.json({ status: 'UP', pid: process.pid });
    });

    // Attendance Routes
    app.post('/api/attendance/tap', (req, res) => AttendanceController.tapAtt(req, res));

    app.listen(PORT, () => {
        console.log(`Worker ${process.pid} started on port ${PORT}`);
    });
}
