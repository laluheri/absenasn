const { DateTime } = require('luxon');

class AttendanceCalculator {
    static BATAS_CHECK_IN_NORMAL = '07:30:00';
    static BATAS_CHECK_IN_TOLERANSI = '08:00:00';
    static JAM_PULANG_NORMAL_5_HARI = '16:00:00';
    static JAM_PULANG_JUMAT_5_HARI = '16:30:00';
    static JAM_PULANG_NORMAL_6_HARI = '14:00:00';
    static JAM_PULANG_JUMAT_6_HARI = '14:30:00';

    static JAM_KERJA_5_HARI = 7.5;
    static JAM_KERJA_6_HARI = 6.25;

    static PEMBAGI_POIN_NORMAL = 3600; // 1 jam
    static PEMBAGI_POIN_JUMAT = 5400;  // 1.5 jam

    constructor(attendanceData, dayWork) {
        this.data = attendanceData;
        this.dayWork = dayWork;
        this.timezone = process.env.TIMEZONE || 'Asia/Makassar';

        // Robust date parsing
        if (this.data.date instanceof Date) {
            this.tanggalAbsen = DateTime.fromJSDate(this.data.date).setZone(this.timezone).startOf('day');
        } else {
            this.tanggalAbsen = DateTime.fromISO(this.data.date, { zone: this.timezone }).startOf('day');
        }

        this.isJumat = this.tanggalAbsen.weekday === 5;
        this.jamKerjaStandar = (this.dayWork === 5) ? AttendanceCalculator.JAM_KERJA_5_HARI : AttendanceCalculator.JAM_KERJA_6_HARI;
        this.pembagiPoin = this.isJumat ? AttendanceCalculator.PEMBAGI_POIN_JUMAT : AttendanceCalculator.PEMBAGI_POIN_NORMAL;
    }

    /**
     * Helper to get yyyy-MM-dd string.
     */
    get dateStr() {
        return this.tanggalAbsen.toISODate();
    }

    /**
     * Helper to parse time string.
     */
    parseTime(timeStr) {
        if (!timeStr) return null;
        // timeStr usually HH:mm:ss
        return DateTime.fromFormat(`${this.dateStr} ${timeStr}`, 'yyyy-MM-dd HH:mm:ss', { zone: this.timezone });
    }

    calculate() {
        if (!this.data.check_in_att && !this.data.check_out_att) {
            return this.buildAbsensiTidakLengkap('TK');
        }
        if (!this.data.check_in_att) {
            return this.buildAbsensiTidakLengkap('TAD');
        }

        const potonganTelatData = this.hitungPotonganTelat();

        if (!this.data.check_out_att) {
            let status = 'TAP';
            if (potonganTelatData.poin > 0) status += ',LD';
            return this.buildAbsensiTidakLengkap(status);
        }

        const potonganPulangCepatData = this.hitungPotonganPulangCepat(potonganTelatData.penyesuaianJadwalPulang);

        const jamKurang = potonganTelatData.poin + potonganPulangCepatData.poin;
        const jamKerjaEfektif = this.jamKerjaStandar - jamKurang;
        const totalPersentase = (this.jamKerjaStandar > 0) ? (jamKerjaEfektif / this.jamKerjaStandar) * 100 : 0;

        return {
            check_in_att: this.data.check_in_att,
            check_out_att: this.data.check_out_att,
            jam_kerja: jamKerjaEfektif,
            jam_kurang: jamKurang,
            count_cp: potonganPulangCepatData.poin,
            count_ld: potonganTelatData.poin,
            time_ld: potonganTelatData.waktu,
            time_cp: potonganPulangCepatData.waktu,
            total: parseFloat(totalPersentase.toFixed(3)),
            status: this.tentukanStatus(potonganTelatData.poin, potonganPulangCepatData.poin),
            done_gak: 'Y',
        };
    }

    hitungPotonganTelat() {
        const checkIn = this.parseTime(this.data.check_in_att);
        if (!checkIn || !checkIn.isValid) return { poin: 0, waktu: '00:00:00', penyesuaianJadwalPulang: 0 };

        const batasCheckIn = this.tanggalAbsen.set({ hour: 7, minute: 30, second: 0, millisecond: 0 });
        const batasToleransi = this.tanggalAbsen.set({ hour: 8, minute: 0, second: 0, millisecond: 0 });

        let penyesuaianJadwalPulang = 0;

        if (checkIn <= batasCheckIn) {
            return { poin: 0, waktu: '00:00:00', penyesuaianJadwalPulang: 0 };
        }

        if (checkIn > batasCheckIn && checkIn <= batasToleransi) {
            penyesuaianJadwalPulang = checkIn.diff(batasCheckIn, 'seconds').seconds;
            return {
                poin: 0,
                waktu: this.formatSeconds(penyesuaianJadwalPulang),
                penyesuaianJadwalPulang: penyesuaianJadwalPulang
            };
        }

        if (checkIn > batasToleransi) {
            const detikTelat = checkIn.diff(batasToleransi, 'seconds').seconds;
            return {
                poin: parseFloat((detikTelat / this.pembagiPoin).toFixed(3)),
                waktu: this.formatSeconds(detikTelat),
                penyesuaianJadwalPulang: 1800 // 30 menit
            };
        }

        return { poin: 0, waktu: '00:00:00', penyesuaianJadwalPulang: 0 };
    }

    hitungPotonganPulangCepat(penyesuaianDetik) {
        const checkOut = this.parseTime(this.data.check_out_att);
        if (!checkOut || !checkOut.isValid) return { poin: 0, waktu: '00:00:00' };

        const jadwalPulangString = this.getJadwalPulangString();
        const [h, m, s] = jadwalPulangString.split(':').map(Number);
        const jadwalPulang = this.tanggalAbsen.set({ hour: h, minute: m, second: s }).plus({ seconds: penyesuaianDetik });

        if (checkOut < jadwalPulang) {
            const detikPulangCepat = jadwalPulang.diff(checkOut, 'seconds').seconds;
            return {
                poin: parseFloat((detikPulangCepat / this.pembagiPoin).toFixed(3)),
                waktu: this.formatSeconds(detikPulangCepat)
            };
        }

        return { poin: 0, waktu: '00:00:00' };
    }

    getJadwalPulangString() {
        if (this.dayWork === 5) {
            return this.isJumat ? AttendanceCalculator.JAM_PULANG_JUMAT_5_HARI : AttendanceCalculator.JAM_PULANG_NORMAL_5_HARI;
        }
        return this.isJumat ? AttendanceCalculator.JAM_PULANG_JUMAT_6_HARI : AttendanceCalculator.JAM_PULANG_NORMAL_6_HARI;
    }

    tentukanStatus(poinTelat, poinPulangCepat) {
        const status = [];
        if (poinTelat > 0) status.push('LD');
        if (poinPulangCepat > 0) status.push('CP');
        return status.length > 0 ? status.join(',') : '';
    }

    buildAbsensiTidakLengkap(status) {
        return {
            check_in_att: this.data.check_in_att,
            check_out_att: this.data.check_out_att,
            jam_kerja: 0,
            jam_kurang: this.jamKerjaStandar,
            count_cp: 0,
            count_ld: 0,
            time_ld: '00:00:00',
            time_cp: '00:00:00',
            total: 0,
            status: status,
            done_gak: 'Y',
        };
    }

    formatSeconds(seconds) {
        return DateTime.fromMillis(seconds * 1000).toUTC().toFormat('HH:mm:ss');
    }
}

module.exports = AttendanceCalculator;
