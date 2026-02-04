const pool = require('../config/database');
const GeoUtils = require('../utils/GeoUtils');
const AttendanceCalculator = require('../utils/AttendanceCalculator');
const { DateTime } = require('luxon');
const NodeCache = require('node-cache');

// TTL in seconds: OPD (1h), Events (15m), DayWork (1d)
const cache = new NodeCache({ stdTTL: 3600, checkperiod: 600 });

class AttendanceService {
    constructor() {
        this.timezone = process.env.TIMEZONE || 'Asia/Makassar';
    }

    get now() {
        return DateTime.now().setZone(this.timezone);
    }

    /**
     * Main process for tapping attendance.
     */
    async processTap(request) {
        const { opd_id, lat, long, employee_id } = request;

        // 1. Fetch OPD (with Cache)
        const cacheKey = `opd_${opd_id}`;
        let opd = cache.get(cacheKey);
        if (!opd) {
            const [opds] = await pool.execute('SELECT * FROM opd WHERE id = ?', [opd_id]);
            opd = opds[0];
            if (opd) cache.set(cacheKey, opd);
        }

        if (!opd) {
            return { status: false, message: 'Data OPD tidak ditemukan.' };
        }

        // 2. Validate Location
        const locations = await this.getValidLocations(opd);
        if (!this.isWithinRadius(lat, long, locations)) {
            return { status: false, message: 'Anda berada di luar radius lokasi absensi yang diizinkan.' };
        }

        // 3. Time Restriction (07:15 - 23:59)
        const startTime = this.now.set({ hour: 7, minute: 15, second: 0 });
        const endTime = this.now.set({ hour: 23, minute: 59, second: 59 });

        if (this.now < startTime || this.now > endTime) {
            return { status: false, message: 'Absensi hanya bisa dilakukan antara pukul 07:15 hingga 23:59.' };
        }

        // 4. Determine Check-in or Check-out (Based on Hour < 12)
        let result;
        if (this.now.hour < 12) {
            result = await this.handleCheckIn(employee_id, opd_id);
        } else {
            result = await this.handleCheckOut(employee_id, opd_id, opd);
        }

        if (result.status) {
            result.locations = locations;
        }

        return result;
    }

    async getValidLocations(opd) {
        const todayStr = this.now.toISODate();
        const nowTimeStr = this.now.toFormat('HH:mm:ss');
        const excludedOpdIds = ['5', '35', '36', '37', '38', '39', '40', '41', '42'];

        // Special case for 2025-09-17 (Moulid Nabi)
        if (
            todayStr === '2025-09-17' &&
            nowTimeStr <= '11:00:00' &&
            !excludedOpdIds.includes(opd.id.toString())
        ) {
            return [{
                name: 'Maulid Nabi Muhammad SAW',
                lat: -8.357226,
                long: 116.160748,
                radius: 80
            }];
        }

        // Caching Events for 15 minutes
        const eventCacheKey = `events_${todayStr}_${Math.floor(this.now.minute / 15)}`;
        let events = cache.get(eventCacheKey);

        if (!events) {
            let eventQuery = 'SELECT * FROM events WHERE event_date = ? AND event_start <= ? AND event_end >= ?';
            let params = [todayStr, nowTimeStr, nowTimeStr];

            if (excludedOpdIds.includes(opd.id.toString()) && todayStr === '2025-09-26') {
                eventQuery += ' AND id NOT IN (77, 78)';
            }

            const [rows] = await pool.execute(eventQuery, params);
            events = rows;
            cache.set(eventCacheKey, events, 900); // 15 mins
        }

        let locations = events.map(event => ({
            name: event.event_name,
            lat: parseFloat(event.event_latitude),
            long: parseFloat(event.event_longitude),
            radius: parseFloat(event.event_radius)
        }));

        // Special case for 2025-09-26
        if (todayStr === '2025-09-26' && nowTimeStr <= '11:00:00') {
            const specialEvents = {
                '17': { name: 'Imtaq Wilayah Kayangan', lat: -8.258594678392074, long: 116.26137014101073, radius: 50 },
                '47': { name: 'Imtaq Wilayah Kayangan', lat: -8.258594678392074, long: 116.26137014101073, radius: 50 },
                '50': { name: 'Imtaq Wilayah Kayangan', lat: -8.258594678392074, long: 116.26137014101073, radius: 50 },
                '23': { name: 'Imtaq Wilayah Bayan', lat: -8.229893715331979, long: 116.42563924520334, radius: 120 },
                '43': { name: 'Imtaq Wilayah Bayan', lat: -8.229893715331979, long: 116.42563924520334, radius: 120 },
                '44': { name: 'Imtaq Wilayah Bayan', lat: -8.229893715331979, long: 116.42563924520334, radius: 120 }
            };

            if (specialEvents[opd.id]) {
                locations.push(specialEvents[opd.id]);
            } else if (excludedOpdIds.includes(opd.id.toString())) {
                locations.push({ name: opd.name, lat: parseFloat(opd.lat), long: parseFloat(opd.long), radius: parseFloat(opd.radius) });
            } else {
                locations.push({ name: 'Imtaq Wilayah Tanjung, Gangga dan Pemenang', lat: -8.35439251971549, long: 116.15854848965546, radius: 85000 });
            }
        } else {
            locations.push({
                name: opd.name,
                lat: parseFloat(opd.lat),
                long: parseFloat(opd.long),
                radius: parseFloat(opd.radius)
            });
        }

        return locations;
    }

    isWithinRadius(userLat, userLong, locations) {
        return locations.some(location => {
            const distance = GeoUtils.haversineDistance(location.lat, location.long, parseFloat(userLat), parseFloat(userLong));
            return distance <= location.radius;
        });
    }

    async handleCheckIn(employee_id, opd_id) {
        const todayStr = this.now.toISODate();
        const nowTimeStr = this.now.toFormat('HH:mm:ss');

        const [attendanceRows] = await pool.execute(
            'SELECT * FROM employee_att WHERE employee_id = ? AND date = ?',
            [employee_id, todayStr]
        );
        const attendance = attendanceRows[0];

        if (attendance && attendance.check_in_att) {
            return { status: false, message: 'Anda sudah melakukan absensi masuk hari ini.' };
        }

        const dayWork = await this.getDayWork(opd_id);
        const jamKerjaDefault = (dayWork === 5) ? 7.5 : 6.25;

        if (attendance) {
            await pool.execute(
                'UPDATE employee_att SET check_in_att = ? WHERE id = ?',
                [nowTimeStr, attendance.id]
            );
        } else {
            await pool.execute(
                'INSERT INTO employee_att (employee_id, date, check_in_att, status, opd_id, unit_id, jam_kerja, done_gak) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [employee_id, todayStr, nowTimeStr, 'TAP', opd_id, opd_id, jamKerjaDefault, 'N']
            );
        }

        // Refresh and check if we need to calculate (if checkout exists)
        const [updatedRows] = await pool.execute(
            'SELECT * FROM employee_att WHERE employee_id = ? AND date = ?',
            [employee_id, todayStr]
        );
        const updated = updatedRows[0];

        if (updated.check_in_att && updated.check_out_att) {
            const calculator = new AttendanceCalculator(updated, dayWork);
            const calculatedData = calculator.calculate();
            await pool.execute(
                `UPDATE employee_att SET 
                    jam_kerja = ?, jam_kurang = ?, count_cp = ?, count_ld = ?, 
                    time_ld = ?, time_cp = ?, total = ?, status = ?, done_gak = ? 
                WHERE id = ?`,
                [
                    calculatedData.jam_kerja, calculatedData.jam_kurang, calculatedData.count_cp, calculatedData.count_ld,
                    calculatedData.time_ld, calculatedData.time_cp, calculatedData.total, calculatedData.status, calculatedData.done_gak,
                    updated.id
                ]
            );
            return {
                status: true,
                message: 'Absensi masuk berhasil (Terhitung otomatis).',
                data: { checkin: nowTimeStr, checkout: updated.check_out_att }
            };
        }

        return {
            status: true,
            message: 'Absensi masuk berhasil.',
            data: {
                checkin: nowTimeStr,
                checkout: attendance ? attendance.check_out_att : null
            }
        };
    }

    async handleCheckOut(employee_id, opd_id, opd) {
        const todayStr = this.now.toISODate();
        const nowTimeStr = this.now.toFormat('HH:mm:ss');

        const [attendanceRows] = await pool.execute(
            'SELECT * FROM employee_att WHERE employee_id = ? AND date = ?',
            [employee_id, todayStr]
        );
        let attendance = attendanceRows[0];
        const dayWork = await this.getDayWork(opd_id);

        if (attendance) {
            await pool.execute(
                'UPDATE employee_att SET check_out_att = ?, status = ? WHERE id = ?',
                [nowTimeStr, '', attendance.id]
            );
        } else {
            await pool.execute(
                'INSERT INTO employee_att (employee_id, date, check_out_att, status, opd_id, unit_id, jam_kerja, done_gak, jam_kurang) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [employee_id, todayStr, nowTimeStr, 'TAD', opd_id, opd_id, 7.5, 'N', 0]
            );
        }

        // Refresh and Calculate
        const [toProcessRows] = await pool.execute(
            'SELECT * FROM employee_att WHERE employee_id = ? AND date = ?',
            [employee_id, todayStr]
        );
        const toProcess = toProcessRows[0];

        const calculator = new AttendanceCalculator(toProcess, dayWork);
        const calculatedData = calculator.calculate();

        // Update with calculation results
        await pool.execute(
            `UPDATE employee_att SET 
        jam_kerja = ?, jam_kurang = ?, count_cp = ?, count_ld = ?, 
        time_ld = ?, time_cp = ?, total = ?, status = ?, done_gak = ? 
      WHERE id = ?`,
            [
                calculatedData.jam_kerja, calculatedData.jam_kurang, calculatedData.count_cp, calculatedData.count_ld,
                calculatedData.time_ld, calculatedData.time_cp, calculatedData.total, calculatedData.status, calculatedData.done_gak,
                toProcess.id
            ]
        );

        return {
            status: true,
            message: 'Absensi pulang berhasil.',
            data: {
                checkin: calculatedData.check_in_att,
                checkout: calculatedData.check_out_att
            }
        };
    }

    async getDayWork(opd_id) {
        const cacheKey = `daywork_${opd_id}`;
        let dayWork = cache.get(cacheKey);
        if (dayWork !== undefined) return dayWork;

        const [rows] = await pool.execute('SELECT day_work FROM opd WHERE id = ?', [opd_id]);
        dayWork = rows[0] ? rows[0].day_work : 5;
        cache.set(cacheKey, dayWork, 86400); // 24 hours
        return dayWork;
    }
}

module.exports = new AttendanceService();
