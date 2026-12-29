import { Router, Response } from 'express';
import https from 'https';
import { query } from '../db';
import { authenticateToken, requireRole, AuthenticatedRequest } from '../middleware/auth';
import { z } from 'zod';

const router = Router();

// Zod validation schemas
const healthRecordSchema = z.object({
  type: z.enum(['allergy', 'chronic_disease', 'lab_report', 'vaccination', 'note']),
  title: z.string().min(2),
  description: z.string().optional(),
  attachments: z.array(z.string()).optional()
});

const reminderSchema = z.object({
  medicineName: z.string().min(2),
  dosage: z.string().optional(),
  morning: z.boolean().default(false),
  afternoon: z.boolean().default(false),
  evening: z.boolean().default(false),
  night: z.boolean().default(false)
});

const adherenceSchema = z.object({
  reminderId: z.string().uuid(),
  date: z.string(), // YYYY-MM-DD
  taken: z.boolean()
});

const appointmentSchema = z.object({
  doctorId: z.string().uuid(),
  appointmentDate: z.string().refine((val) => !isNaN(Date.parse(val)), { message: "Invalid date string" }),
  type: z.enum(['video', 'voice', 'chat']),
  reason: z.string().optional()
});

const messageSchema = z.object({
  receiverId: z.string().uuid(),
  appointmentId: z.string().uuid().optional(),
  content: z.string().min(1),
  audioUrl: z.string().optional()
});

// Use authentication and lock to 'patient' role
router.use(authenticateToken);
router.use(requireRole(['patient']));

// GET /api/patient/dashboard
router.get('/dashboard', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;

    // 1. Fetch upcoming appointments
    const nowIso = new Date().toISOString();
    const appointments = await query(
      `SELECT a.*, u.name as doctor_name, dp.specialty 
       FROM appointments a
       JOIN users u ON a.doctor_id = u.id
       JOIN doctor_profiles dp ON u.id = dp.user_id
       WHERE a.patient_id = $1 AND a.appointment_date >= $2 AND a.status != 'cancelled'
       ORDER BY a.appointment_date ASC LIMIT 5`,
      [patientId, nowIso]
    );

    // 2. Fetch medication reminders
    const reminders = await query(
      `SELECT * FROM reminders WHERE patient_id = $1 AND active = true`,
      [patientId]
    );

    // 3. Fetch adherence log for today
    const today = new Date().toISOString().split('T')[0];
    const logs = await query(
      `SELECT al.* FROM adherence_logs al
       JOIN reminders r ON al.reminder_id = r.id
       WHERE r.patient_id = $1 AND al.date = $2`,
      [patientId, today]
    );

    // 4. Fetch recent consultations
    const consultations = await query(
      `SELECT * FROM consultations WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 5`,
      [patientId]
    );

    // 5. Fetch prescriptions
    const prescriptions = await query(
      `SELECT p.*, u.name as doctor_name 
       FROM prescriptions p
       JOIN users u ON p.doctor_id = u.id
       WHERE p.patient_id = $1 ORDER BY p.date_issued DESC LIMIT 5`,
      [patientId]
    );

    // Calculate a dynamic health score based on adherence rates and risk reports
    // Defaults to 80, drops based on high risk consultations or poor medication adherence
    let healthScore = 85;
    const pastLogs = await query(
      `SELECT taken FROM adherence_logs al 
       JOIN reminders r ON al.reminder_id = r.id 
       WHERE r.patient_id = $1`, 
      [patientId]
    );
    if (pastLogs.rows.length > 0) {
      const takenCount = pastLogs.rows.filter(l => l.taken).length;
      const adherenceRate = (takenCount / pastLogs.rows.length) * 100;
      healthScore = Math.round(50 + (adherenceRate * 0.5));
    }

    res.json({
      healthScore,
      appointments: appointments.rows,
      reminders: reminders.rows,
      adherenceToday: logs.rows,
      recentConsultations: consultations.rows,
      prescriptions: prescriptions.rows
    });
  } catch (error) {
    console.error('Patient dashboard fetch error:', error);
    res.status(500).json({ error: 'Failed to retrieve dashboard metadata' });
  }
});

// HEALTH RECORDS
// GET /api/patient/records
router.get('/records', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await query(
      'SELECT * FROM health_records WHERE patient_id = $1 ORDER BY date_recorded DESC',
      [req.user?.id]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Fetch health records error:', error);
    res.status(500).json({ error: 'Failed to fetch health records' });
  }
});

// POST /api/patient/records
router.post('/records', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const data = healthRecordSchema.parse(req.body);
    const result = await query(
      `INSERT INTO health_records (patient_id, type, title, description, attachments) 
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [req.user?.id, data.type, data.title, data.description || '', JSON.stringify(data.attachments || [])]
    );
    res.status(201).json(result.rows[0]);
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors.map((e) => e.message).join(', ') });
    console.error('Add health record error:', error);
    res.status(500).json({ error: 'Failed to add health record' });
  }
});

// REMINDERS & ADHERENCE
// GET /api/patient/reminders
router.get('/reminders', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await query('SELECT * FROM reminders WHERE patient_id = $1 ORDER BY created_at DESC', [req.user?.id]);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch reminders' });
  }
});

// POST /api/patient/reminders
router.post('/reminders', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const data = reminderSchema.parse(req.body);
    const result = await query(
      `INSERT INTO reminders (patient_id, medicine_name, dosage, morning, afternoon, evening, night)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [req.user?.id, data.medicineName, data.dosage || '', data.morning, data.afternoon, data.evening, data.night]
    );
    res.status(201).json(result.rows[0]);
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors.map((e) => e.message).join(', ') });
    res.status(500).json({ error: 'Failed to create reminder' });
  }
});

// PUT /api/patient/reminders/:id
router.put('/reminders/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { active } = req.body;
    if (typeof active !== 'boolean') {
      return res.status(400).json({ error: 'active boolean field is required' });
    }
    const result = await query(
      'UPDATE reminders SET active = $1 WHERE id = $2 AND patient_id = $3 RETURNING *',
      [active, req.params.id, req.user?.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Reminder not found' });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update reminder' });
  }
});

// DELETE /api/patient/reminders/:id
router.delete('/reminders/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await query('DELETE FROM reminders WHERE id = $1 AND patient_id = $2 RETURNING *', [req.params.id, req.user?.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Reminder not found' });
    res.json({ message: 'Reminder deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete reminder' });
  }
});

// POST /api/patient/adherence
router.post('/adherence', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { reminderId, date, taken } = adherenceSchema.parse(req.body);
    
    // Verify reminder belongs to patient
    const check = await query('SELECT id FROM reminders WHERE id = $1 AND patient_id = $2', [reminderId, req.user?.id]);
    if (check.rows.length === 0) return res.status(403).json({ error: 'Invalid reminder ID' });

    const result = await query(
      `INSERT INTO adherence_logs (reminder_id, date, taken, taken_at)
       VALUES ($1, $2, $3, CASE WHEN $3 = true THEN NOW() ELSE NULL END)
       ON CONFLICT (reminder_id, date) 
       DO UPDATE SET taken = EXCLUDED.taken, taken_at = EXCLUDED.taken_at
       RETURNING *`,
      [reminderId, date, taken]
    );
    res.json(result.rows[0]);
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors.map((e) => e.message).join(', ') });
    console.error('Adherence logging error:', error);
    res.status(500).json({ error: 'Failed to log adherence status' });
  }
});

// DOCTORS & APPOINTMENTS
// GET /api/patient/doctors
router.get('/doctors', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await query(
      `SELECT u.id, u.name, u.email, u.phone, dp.specialty, dp.license_number, dp.bio, dp.clinic_address, dp.consultation_fee
       FROM users u
       JOIN doctor_profiles dp ON u.id = dp.user_id
       WHERE u.role = 'doctor' AND dp.is_verified = true`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch verified doctors list' });
  }
});

// POST /api/patient/appointments
router.post('/appointments', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { doctorId, appointmentDate, type, reason } = appointmentSchema.parse(req.body);
    const patientId = req.user?.id;

    // Verify that both the doctor and patient exist in the current database
    const doctorCheck = await query(
      `SELECT id FROM users WHERE id = $1 AND role = 'doctor'`,
      [doctorId]
    );
    if (!doctorCheck || doctorCheck.rows.length === 0) {
      return res.status(400).json({ error: 'Selected doctor not found. Please refresh the page and try again.' });
    }

    const patientCheck = await query(
      `SELECT id FROM users WHERE id = $1 AND role = 'patient'`,
      [patientId]
    );
    if (!patientCheck || patientCheck.rows.length === 0) {
      return res.status(400).json({ error: 'Patient account not found. Please re-login.' });
    }

    const result = await query(
      `INSERT INTO appointments (patient_id, doctor_id, appointment_date, type, reason, status)
       VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING *`,
      [patientId, doctorId, appointmentDate, type, reason || '']
    );
    res.status(201).json(result.rows[0]);
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors.map((e) => e.message).join(', ') });
    console.error("Error booking appointment:", error);
    res.status(500).json({ error: 'Failed to book appointment', details: error?.message || String(error) });
  }
});

// GET /api/patient/prescriptions
router.get('/prescriptions', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await query(
      `SELECT p.*, u.name as doctor_name, dp.specialty
       FROM prescriptions p
       JOIN users u ON p.doctor_id = u.id
       JOIN doctor_profiles dp ON u.id = dp.user_id
       WHERE p.patient_id = $1 ORDER BY p.date_issued DESC`,
      [req.user?.id]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch prescriptions' });
  }
});

// CHAT MESSAGES WITH DOCTORS
// GET /api/patient/messages/:doctorId
router.get('/messages/:doctorId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const doctorId = req.params.doctorId;

    const result = await query(
      `SELECT * FROM messages 
       WHERE (sender_id = $1 AND receiver_id = $2) 
          OR (sender_id = $2 AND receiver_id = $1)
       ORDER BY created_at ASC`,
      [patientId, doctorId]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve messages' });
  }
});

// POST /api/patient/messages
router.post('/messages', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { receiverId, appointmentId, content, audioUrl } = messageSchema.parse(req.body);
    const senderId = req.user?.id;

    const result = await query(
      `INSERT INTO messages (sender_id, receiver_id, appointment_id, content, audio_url)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [senderId, receiverId, appointmentId || null, content, audioUrl || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.errors.map((e) => e.message).join(', ') });
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// GET /api/patient/appointments/:appointmentId/messages — fetch message history for a consultation
router.get('/appointments/:appointmentId/messages', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { appointmentId } = req.params;
    const patientId = req.user?.id;

    // Verify patient owns this appointment
    const appts = await query(
      `SELECT * FROM appointments WHERE id = $1 AND patient_id = $2`,
      [appointmentId, patientId]
    );
    if (!appts || appts.rows.length === 0) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const messages = await query(
      `SELECT m.*, u.name as sender_name, u.role as sender_role
       FROM messages m
       JOIN users u ON m.sender_id = u.id
       WHERE m.appointment_id = $1
       ORDER BY m.created_at ASC LIMIT 200`,
      [appointmentId]
    );
    res.json(messages?.rows || []);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// GET /api/patient/appointments/active — get accepted appointments within current time window
router.get('/appointments/active', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const now = new Date().toISOString();

    const appts = await query(
      `SELECT a.*, u.name as doctor_name, dp.specialty
       FROM appointments a
       JOIN users u ON a.doctor_id = u.id
       JOIN doctor_profiles dp ON u.id = dp.user_id
       WHERE a.patient_id = $1
         AND a.status = 'accepted'
         AND a.appointment_date <= $2
         AND a.appointment_date >= $3`,
      [patientId, now, new Date(Date.now() - 60 * 60 * 1000).toISOString()]
    );
    res.json(appts?.rows || []);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch active appointments' });
  }
});

// GET /api/patient/profile — get complete patient details including SOS metadata
router.get('/profile', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const result = await query(
      `SELECT id, email, name, phone, age, gender, height, weight, pregnancy_status, blood_group, allergies, medical_history, emergency_contacts FROM users WHERE id = $1`,
      [patientId]
    );
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch patient profile' });
  }
});

// POST /api/patient/profile — update patient details including SOS metadata (supports partial updates)
router.post('/profile', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const existingRes = await query(
      `SELECT name, phone, age, gender, height, weight, pregnancy_status, blood_group, allergies, medical_history, emergency_contacts FROM users WHERE id = $1`,
      [patientId]
    );
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    const existing = existingRes.rows[0];
    const body = req.body || {};

    const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name;
    const nextPhone = body.phone !== undefined ? (body.phone || null) : existing.phone;
    const nextAge = body.age !== undefined ? (body.age || null) : existing.age;
    const nextGender = body.gender !== undefined ? (body.gender || null) : existing.gender;
    const nextHeight = body.height !== undefined ? (body.height || null) : existing.height;
    const nextWeight = body.weight !== undefined ? (body.weight || null) : existing.weight;
    const nextPregnancy = body.pregnancyStatus !== undefined ? Boolean(body.pregnancyStatus) : Boolean(existing.pregnancy_status);
    const nextBloodGroup = body.bloodGroup !== undefined ? (body.bloodGroup || null) : existing.blood_group;
    const nextAllergies = body.allergies !== undefined ? (body.allergies || null) : existing.allergies;
    const nextMedicalHistory = body.medicalHistory !== undefined ? (body.medicalHistory || null) : existing.medical_history;
    const nextEmergencyContacts = body.emergencyContacts !== undefined ? (body.emergencyContacts || null) : existing.emergency_contacts;

    await query(
      `UPDATE users 
       SET name = $1, phone = $2, age = $3, gender = $4, height = $5, weight = $6, pregnancy_status = $7, blood_group = $8, allergies = $9, medical_history = $10, emergency_contacts = $11
       WHERE id = $12`,
      [
        nextName, nextPhone, nextAge, nextGender, nextHeight, nextWeight,
        nextPregnancy, nextBloodGroup, nextAllergies, nextMedicalHistory, nextEmergencyContacts,
        patientId
      ]
    );

    res.json({ message: 'Profile updated successfully' });
  } catch (error) {
    console.error('Update patient profile error:', error);
    res.status(500).json({ error: 'Failed to update patient profile' });
  }
});

// GET /api/patient/wellness — retrieve history of wellness logs for progress charts
router.get('/wellness', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const result = await query(
      `SELECT * FROM daily_wellness WHERE patient_id = $1 ORDER BY date ASC LIMIT 30`,
      [patientId]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch wellness data' });
  }
});

// POST /api/patient/wellness — record/update daily wellness stats
router.post('/wellness', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const { date, sleepHours, mood, stressLevel, waterIntake, exerciseMins, weight, energyLevel, painLevel, temperature, bloodPressure, sugarLevel } = req.body;
    const logDate = typeof date === 'string' && date.trim() ? date.trim() : new Date().toISOString().split('T')[0];

    // Auto-calculate Daily Health Score (0-100)
    let score = 50; // base
    if (typeof sleepHours === 'number') {
      if (sleepHours >= 7 && sleepHours <= 9) score += 15;
      else if (sleepHours > 5) score += 5;
    }

    if (mood === 'excellent' || mood === 'happy') score += 15;
    else if (mood === 'good') score += 10;

    if (stressLevel === 'low') score += 15;
    else if (stressLevel === 'medium') score += 5;

    if (typeof waterIntake === 'number') {
      if (waterIntake >= 2.5) score += 15;
      else if (waterIntake >= 1.5) score += 8;
    }

    if (typeof exerciseMins === 'number') {
      if (exerciseMins >= 30) score += 15;
      else if (exerciseMins > 0) score += 8;
    }

    if (typeof energyLevel === 'number' && energyLevel >= 4) score += 10;
    if (typeof painLevel === 'number' && painLevel <= 2) score += 10;
    if (score > 100) score = 100;
    if (score < 10) score = 10;

    await query(
      `INSERT INTO daily_wellness (patient_id, date, sleep_hours, mood, stress_level, water_intake, exercise_mins, weight, energy_level, pain_level, temperature, blood_pressure, sugar_level, health_score)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (patient_id, date) DO UPDATE SET
         sleep_hours = EXCLUDED.sleep_hours,
         mood = EXCLUDED.mood,
         stress_level = EXCLUDED.stress_level,
         water_intake = EXCLUDED.water_intake,
         exercise_mins = EXCLUDED.exercise_mins,
         weight = EXCLUDED.weight,
         energy_level = EXCLUDED.energy_level,
         pain_level = EXCLUDED.pain_level,
         temperature = EXCLUDED.temperature,
         blood_pressure = EXCLUDED.blood_pressure,
         sugar_level = EXCLUDED.sugar_level,
         health_score = EXCLUDED.health_score`,
      [
        patientId, logDate, sleepHours ?? null, mood || null, stressLevel || null, waterIntake ?? null, exerciseMins ?? null,
        weight ?? null, energyLevel ?? null, painLevel ?? null, temperature ?? null, bloodPressure || null, sugarLevel ?? null,
        score
      ]
    );

    res.json({ message: 'Wellness log recorded successfully', score });
  } catch (error) {
    console.error('Error saving wellness log:', error);
    res.status(500).json({ error: 'Failed to record wellness log' });
  }
});

// GET /api/patient/diet — retrieve active diet plan
router.get('/diet', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const result = await query(
      `SELECT * FROM diet_plans WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [patientId]
    );
    res.json(result.rows[0] || null);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch diet plan' });
  }
});

// POST /api/patient/diet — create / save custom diet plan
router.post('/diet', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const patientId = req.user?.id;
    const { breakfast, lunch, dinner, snacks, calories, protein, carbs, fat, waterIntake, goals } = req.body;
    
    const result = await query(
      `INSERT INTO diet_plans (patient_id, breakfast, lunch, dinner, snacks, calories, protein, carbs, fat, water_intake, goals)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [
        patientId, breakfast, lunch, dinner, snacks, calories || null, protein || null, carbs || null, fat || null, waterIntake || null, goals || ''
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Failed to save diet plan' });
  }
});

// Helper for proxying HTTPS requests with a User-Agent
const fetchHttpsJson = (url: string, timeoutMs = 9000): Promise<string> => {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'CareAssist-AI-Platform/1.0 (contact: support@careassist.ai)',
        'Accept': 'application/json'
      },
      timeout: timeoutMs
    }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchHttpsJson(res.headers.location, timeoutMs).then(resolve).catch(reject);
      }
      if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
        res.resume();
        return reject(new Error(`Status Code: ${res.statusCode}`));
      }
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    });

    req.on('error', (err) => reject(err));
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
  });
};

// GET /api/patient/nearby-places — Multi-provider OSM proxy (Overpass mirrors + Photon + Nominatim fallback)
router.get('/nearby-places', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const lat = parseFloat(req.query.lat as string);
    const lon = parseFloat(req.query.lon as string);
    const category = req.query.category as string;
    const parsedRadius = parseInt(req.query.radius as string || '5000', 10);
    const radius = Number.isNaN(parsedRadius) ? 5000 : Math.min(Math.max(parsedRadius, 500), 25000);

    if (isNaN(lat) || isNaN(lon) || !category) {
      return res.status(400).json({ error: 'Latitude, longitude and category are required' });
    }

    const altTags: Record<string, string[]> = {
      hospitals: ['amenity=hospital', 'healthcare=hospital'],
      clinics: ['amenity=clinic', 'amenity=doctors', 'healthcare=clinic'],
      pharmacies: ['amenity=pharmacy', 'healthcare=pharmacy'],
      diagnostic_centers: ['amenity=laboratory', 'healthcare=laboratory'],
      blood_banks: ['amenity=blood_bank', 'healthcare=blood_bank'],
    };

    const searchKeywords: Record<string, string[]> = {
      hospitals: ['hospital'],
      clinics: ['clinic'],
      pharmacies: ['pharmacy'],
      diagnostic_centers: ['diagnostic center', 'laboratory'],
      blood_banks: ['blood bank'],
    };

    const tags = altTags[category] || ['amenity=hospital', 'healthcare=hospital'];
    const tagFilters = tags
      .map(tag => {
        const [key, val] = tag.split('=');
        return val ? `node["${key}"="${val}"](around:${radius},${lat},${lon});way["${key}"="${val}"](around:${radius},${lat},${lon});` : '';
      })
      .join('\n');

    const overpassQuery = `[out:json][timeout:10];(\n${tagFilters}\n);out center tags;`;
    const overpassMirrors = [
      `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(overpassQuery)}`,
      `https://overpass.kumi.systems/api/interpreter?data=${encodeURIComponent(overpassQuery)}`
    ];

    for (const mirrorUrl of overpassMirrors) {
      try {
        const responseText = await fetchHttpsJson(mirrorUrl, 9000);
        const parsedData = JSON.parse(responseText);
        if (Array.isArray(parsedData?.elements) && parsedData.elements.length > 0) {
          return res.json(parsedData);
        }
      } catch (mirrorErr: any) {
        console.warn(`Overpass mirror failed (${mirrorUrl.split('?')[0]}):`, mirrorErr?.message || mirrorErr);
      }
    }

    // Fallback 1: Photon OSM Search API (fast, proximity-biased)
    const terms = searchKeywords[category] || ['hospital'];
    const photonElements: any[] = [];
    for (const term of terms) {
      try {
        const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(term)}&lat=${lat}&lon=${lon}&limit=20`;
        const photonText = await fetchHttpsJson(photonUrl, 8000);
        const photonData = JSON.parse(photonText);
        for (const feat of (photonData?.features || [])) {
          const [fLon, fLat] = feat?.geometry?.coordinates || [];
          const props = feat?.properties || {};
          if (typeof fLat !== 'number' || typeof fLon !== 'number') continue;
          photonElements.push({
            id: props.osm_id || Math.floor(Math.random() * 1e9),
            lat: fLat,
            lon: fLon,
            tags: {
              name: props.name || term,
              amenity: category,
              'addr:housenumber': props.housenumber,
              'addr:street': props.street,
              'addr:city': props.city || props.county || props.state,
            }
          });
        }
        if (photonElements.length > 0) break;
      } catch (photonErr: any) {
        console.warn('Photon fallback failed:', photonErr?.message || photonErr);
      }
    }

    if (photonElements.length > 0) {
      return res.json({ elements: photonElements, source: 'photon' });
    }

    // Fallback 2: Nominatim bounded search
    const latDelta = radius / 111000;
    const lonDelta = radius / (111000 * Math.max(Math.cos((lat * Math.PI) / 180), 0.2));
    const viewbox = `${lon - lonDelta},${lat + latDelta},${lon + lonDelta},${lat - latDelta}`;
    const nomElements: any[] = [];

    for (const term of terms) {
      try {
        const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(term)}&format=jsonv2&addressdetails=1&extratags=1&limit=20&bounded=1&viewbox=${encodeURIComponent(viewbox)}`;
        const nomText = await fetchHttpsJson(nomUrl, 8000);
        const nomData = JSON.parse(nomText);
        if (Array.isArray(nomData)) {
          for (const item of nomData) {
            const nLat = parseFloat(item.lat);
            const nLon = parseFloat(item.lon);
            if (Number.isNaN(nLat) || Number.isNaN(nLon)) continue;
            nomElements.push({
              id: item.place_id || Math.floor(Math.random() * 1e9),
              lat: nLat,
              lon: nLon,
              tags: {
                name: item.name || item.display_name?.split(',')[0] || term,
                amenity: category,
                phone: item.extratags?.phone || item.extratags?.['contact:phone'],
                opening_hours: item.extratags?.opening_hours,
                'addr:street': item.address?.road,
                'addr:city': item.address?.city || item.address?.town || item.address?.suburb,
                'addr:full': item.display_name
              }
            });
          }
        }
        if (nomElements.length > 0) break;
      } catch (nomErr: any) {
        console.warn('Nominatim fallback failed:', nomErr?.message || nomErr);
      }
    }

    return res.json({ elements: nomElements, source: 'nominatim' });
  } catch (error: any) {
    console.error('Nearby places proxy error:', error);
    res.status(500).json({ error: 'Failed to fetch nearby places', details: error.message });
  }
});

export default router;
