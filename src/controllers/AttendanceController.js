const AttendanceService = require('../services/AttendanceService');
const { DateTime } = require('luxon');

class AttendanceController {
    async tapAtt(req, res) {
        try {
            const { opd_id, lat, long, employee_id } = req.body;

            // Validation
            if (!opd_id || !lat || !long || !employee_id) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Missing required parameters: opd_id, lat, long, employee_id'
                });
            }

            const result = await AttendanceService.processTap(req.body);

            if (result.status) {
                const now = DateTime.now().setZone(process.env.TIMEZONE || 'Asia/Makassar');

                return res.status(200).json({
                    status: 'success',
                    message: 'OK',
                    data: {
                        locations: result.locations,
                        additionalData: {
                            today: now.toFormat('yyyy-MM-dd HH:mm:ss'),
                            checkin: result.data.checkin,
                            checkout: result.data.checkout
                        }
                    }
                });
            } else {
                return res.status(400).json({
                    status: 'error',
                    message: result.message
                });
            }
        } catch (error) {
            console.error('AttendanceController Error:', error);
            return res.status(500).json({
                status: 'error',
                message: 'Internal Server Error',
                error: error.message
            });
        }
    }
}

module.exports = new AttendanceController();
