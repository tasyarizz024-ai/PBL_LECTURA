const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const xlsx = require('xlsx');
const { pool } = require('../config/db');
const { getProdiScope } = require('../utils/tenantScope');

/**
 * Controller untuk Manajemen Pengguna (Admin Dashboard)
 */

const normalizeAccount = (input) => {
  const role = String(input.role || '').trim().toLowerCase();
  const email = String(input.email || '').trim().toLowerCase();
  const nama = String(input.nama || '').trim();
  const password = input.password;
  const prodiId = Number(input.prodi_id);
  const nip = typeof input.nip === 'string' ? input.nip.trim() : '';
  const nim = typeof input.nim === 'string' ? input.nim.trim() : '';
  const jabatan = String(input.jabatan || '').trim();

  if (!['dosen', 'mahasiswa'].includes(role)) {
    throw new Error("Role harus berupa 'dosen' atau 'mahasiswa'.");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 100) {
    throw new Error('Email tidak valid atau melebihi 100 karakter.');
  }
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Password wajib diisi minimal 8 karakter.');
  }
  if (Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Password tidak boleh melebihi 72 byte.');
  }
  if (!nama || nama.length > 100) {
    throw new Error('Nama wajib diisi dan maksimal 100 karakter.');
  }
  if (!Number.isInteger(prodiId) || prodiId < 1) {
    throw new Error('Program studi wajib dipilih.');
  }

  if (role === 'dosen') {
    if (!nip || nip.length > 20) {
      throw new Error('NIP wajib berupa teks dan maksimal 20 karakter.');
    }
  } else if (!nim || nim.length > 20) {
    throw new Error('NIM wajib berupa teks dan maksimal 20 karakter.');
  }

  return {
    role,
    email,
    password,
    nama,
    prodi_id: prodiId,
    nip,
    nim,
    jabatan: jabatan.slice(0, 50),
  };
};

const createAccount = async (conn, account, adminUser) => {
  const scope = getProdiScope(adminUser, 'p', 'j');
  const [prodis] = await conn.query(
    `SELECT p.id, p.nama_prodi, j.campus_id
     FROM prodi p JOIN jurusan j ON j.id = p.jurusan_id
     WHERE p.id = ? AND ${scope.sql} LIMIT 1`,
    [account.prodi_id, ...scope.params]
  );
  if (!prodis.length) {
    throw new Error('Program studi tidak ditemukan atau berada di luar cakupan admin.');
  }

  const [emails] = await conn.query('SELECT id FROM users WHERE email = ? LIMIT 1', [account.email]);
  if (emails.length) throw new Error(`Email '${account.email}' sudah terdaftar.`);

  if (account.role === 'dosen') {
    const [nips] = await conn.query('SELECT id FROM dosen WHERE nip = ? LIMIT 1', [account.nip]);
    if (nips.length) throw new Error(`NIP '${account.nip}' sudah terdaftar.`);
  } else {
    const [nims] = await conn.query('SELECT id FROM mahasiswa WHERE nim = ? LIMIT 1', [account.nim]);
    if (nims.length) throw new Error(`NIM '${account.nim}' sudah terdaftar.`);
  }

  const passwordHash = await bcrypt.hash(account.password, 10);
  const [userResult] = await conn.query(
    `INSERT INTO users (email, password, role, campus_id, display_name)
     VALUES (?, ?, ?, ?, ?)`,
    [account.email, passwordHash, account.role, prodis[0].campus_id, account.nama]
  );

  let profileId;
  if (account.role === 'dosen') {
    const [profileResult] = await conn.query(
      `INSERT INTO dosen (user_id, prodi_id, nip, nama, jabatan, gps_enabled)
       VALUES (?, ?, ?, ?, ?, FALSE)`,
      [
        userResult.insertId,
        account.prodi_id,
        account.nip,
        account.nama,
        account.jabatan || 'Asisten Ahli',
      ]
    );
    profileId = profileResult.insertId;
    await conn.query(
      `INSERT INTO current_status (dosen_id, status_type, last_updated)
       VALUES (?, 'tidak_diketahui', NOW())`,
      [profileId]
    );
  } else {
    const [profileResult] = await conn.query(
      `INSERT INTO mahasiswa (user_id, nim, nama, prodi, prodi_id)
       VALUES (?, ?, ?, ?, ?)`,
      [userResult.insertId, account.nim, account.nama, prodis[0].nama_prodi, account.prodi_id]
    );
    profileId = profileResult.insertId;
  }

  return {
    id: userResult.insertId,
    email: account.email,
    role: account.role,
    profile_id: profileId,
    nama: account.nama,
    nomor_induk: account.role === 'dosen' ? account.nip : account.nim,
  };
};

/**
 * GET /api/admin/users
 * Mengambil daftar seluruh pengguna (Admin, Dosen, Mahasiswa)
 * Query: role (all|admin|dosen|mahasiswa), search, page, limit
 */
const getUsers = async (req, res) => {
  try {
    const { role, search } = req.query;
    let query = `
      SELECT 
        u.id,
        u.email,
        u.role,
        u.created_at,
        u.updated_at,
        COALESCE(m.nama, d.nama, 'Administrator') AS nama,
        COALESCE(m.nim, d.nip, '-') AS nomor_induk,
        m.nim,
        m.prodi AS mahasiswa_prodi,
        d.id AS dosen_id,
        d.nip,
        d.jabatan AS dosen_jabatan,
        d.gps_enabled,
        COALESCE(d.prodi_id, m.prodi_id) AS prodi_id,
        p.nama_prodi,
        j.nama_jurusan
      FROM users u
      LEFT JOIN mahasiswa m ON m.user_id = u.id
      LEFT JOIN dosen d      ON d.user_id = u.id
      LEFT JOIN prodi p      ON p.id = COALESCE(d.prodi_id, m.prodi_id)
      LEFT JOIN jurusan j    ON p.jurusan_id = j.id
      WHERE 1=1
    `;
    const params = [];

    if (req.user.role !== 'superadmin') {
      if (!req.user.campus_id) {
        query += ' AND 1 = 0';
      } else {
        query += ' AND u.campus_id = ?';
        params.push(req.user.campus_id);
      }
    }

    if (req.user.role === 'admin_prodi') {
      const dosenScope = getProdiScope(req.user, 'p_scope', 'j_scope');
      const mahasiswaScope = getProdiScope(req.user, 'p_scope_m', 'j_scope_m');
      query += ` AND u.role IN ('dosen', 'mahasiswa') AND (
        EXISTS (
          SELECT 1 FROM dosen d_scope
          JOIN prodi p_scope ON p_scope.id = d_scope.prodi_id
          JOIN jurusan j_scope ON j_scope.id = p_scope.jurusan_id
          WHERE d_scope.user_id = u.id AND ${dosenScope.sql}
        ) OR EXISTS (
          SELECT 1 FROM mahasiswa m_scope
          JOIN prodi p_scope_m ON p_scope_m.id = m_scope.prodi_id
          JOIN jurusan j_scope_m ON j_scope_m.id = p_scope_m.jurusan_id
          WHERE m_scope.user_id = u.id AND ${mahasiswaScope.sql}
        )
      )`;
      params.push(...dosenScope.params, ...mahasiswaScope.params);
    }

    if (role && ['admin', 'dosen', 'mahasiswa'].includes(role.toLowerCase())) {
      if (role.toLowerCase() === 'admin') {
        query += " AND u.role IN ('superadmin', 'admin_kampus', 'admin_prodi')";
      } else {
        query += ' AND u.role = ?';
        params.push(role.toLowerCase());
      }
    }

    if (search && search.trim()) {
      const keyword = `%${search.trim()}%`;
      query += ` AND (
        u.email LIKE ? OR 
        m.nama LIKE ? OR 
        m.nim LIKE ? OR 
        d.nama LIKE ? OR 
        d.nip LIKE ? OR
        p.nama_prodi LIKE ?
      )`;
      params.push(keyword, keyword, keyword, keyword, keyword, keyword);
    }

    query += ' ORDER BY u.created_at DESC';

    const [rows] = await pool.query(query, params);

    return res.status(200).json({
      success: true,
      total: rows.length,
      data: rows,
    });
  } catch (error) {
    console.error('getUsers Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil daftar pengguna.',
      error: error.message,
    });
  }
};

/**
 * GET /api/admin/users/meta/prodi
 * Ambil daftar prodi untuk pilihan dropdown saat admin menambah dosen/mahasiswa
 */
const getProdiList = async (req, res) => {
  try {
    const scope = getProdiScope(req.user, 'p', 'j');
    const [rows] = await pool.query(`
      SELECT p.id, p.nama_prodi, j.id AS jurusan_id, j.nama_jurusan
      FROM prodi p
      JOIN jurusan j ON p.jurusan_id = j.id
      WHERE ${scope.sql}
      ORDER BY j.nama_jurusan ASC, p.nama_prodi ASC
    `, scope.params);
    return res.status(200).json({
      success: true,
      data: rows,
    });
  } catch (error) {
    console.error('getProdiList Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengambil data prodi.',
      error: error.message,
    });
  }
};

/**
 * POST /api/admin/users
 * Menambahkan pengguna baru (Mahasiswa atau Dosen)
 * Body:
 *   - role: 'dosen' | 'mahasiswa'
 *   - email: string
 *   - password: string
 *   - (jika dosen): nip, nama, prodi_id, jabatan?, foto?
 *   - (jika mahasiswa): nim, nama, prodi?
 */
const createUser = async (req, res) => {
  let conn;
  try {
    const account = normalizeAccount(req.body);
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const created = await createAccount(conn, account, req.user);
    await conn.commit();

    return res.status(201).json({
      success: true,
      message: `Akun ${account.role} berhasil dibuat.`,
      data: created,
    });
  } catch (error) {
    if (conn) await conn.rollback();
    console.error('createUser Error:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'Email atau nomor induk sudah terdaftar.' });
    }
    if (!error.code) {
      return res.status(400).json({ success: false, message: error.message });
    }
    return res.status(500).json({
      success: false,
      message: 'Gagal menambahkan pengguna baru.',
    });
  } finally {
    if (conn) conn.release();
  }
};

const downloadUserTemplate = async (req, res) => {
  try {
    const scope = getProdiScope(req.user, 'p', 'j');
    const [prodis] = await pool.query(
      `SELECT p.id, p.nama_prodi, j.nama_jurusan
       FROM prodi p JOIN jurusan j ON j.id = p.jurusan_id
       WHERE ${scope.sql}
       ORDER BY j.nama_jurusan, p.nama_prodi`,
      scope.params
    );
    const workbook = xlsx.utils.book_new();
    const accounts = xlsx.utils.aoa_to_sheet([
      ['role', 'email', 'password', 'nama', 'prodi_id', 'nip', 'nim', 'jabatan'],
      ['', '', '', '', '', '', '', ''],
    ]);
    accounts['!cols'] = [
      { wch: 16 }, { wch: 30 }, { wch: 22 }, { wch: 30 },
      { wch: 12 }, { wch: 22 }, { wch: 18 }, { wch: 20 },
    ];
    const guide = xlsx.utils.aoa_to_sheet([
      ['Petunjuk impor akun LECTURA'],
      ['Isi satu baris untuk setiap akun baru. Jangan mengisi atau mengubah akun yang sudah ada.'],
      ['role: dosen atau mahasiswa'],
      ['email: email kampus yang unik'],
      ['password: password awal minimal 8 karakter (maksimal 72 byte)'],
      ['nama: nama lengkap'],
      ['prodi_id: gunakan ID pada sheet Program Studi'],
      ['nip: wajib untuk dosen; masukkan sebagai teks agar digit tidak berubah'],
      ['nim: wajib untuk mahasiswa; masukkan sebagai teks agar digit tidak berubah'],
      ['jabatan: opsional untuk dosen'],
      ['Semua akun yang diimpor harus termasuk dalam kampus/prodi yang menjadi cakupan admin.'],
    ]);
    guide['!cols'] = [{ wch: 110 }];
    const programStudi = xlsx.utils.aoa_to_sheet([
      ['prodi_id', 'nama_prodi', 'nama_jurusan'],
      ...prodis.map((prodi) => [prodi.id, prodi.nama_prodi, prodi.nama_jurusan]),
    ]);
    programStudi['!cols'] = [{ wch: 12 }, { wch: 36 }, { wch: 36 }];
    xlsx.utils.book_append_sheet(workbook, accounts, 'Akun');
    xlsx.utils.book_append_sheet(workbook, programStudi, 'Program Studi');
    xlsx.utils.book_append_sheet(workbook, guide, 'Petunjuk');
    const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="template_akun_lectura.xlsx"');
    return res.send(buffer);
  } catch (error) {
    console.error('downloadUserTemplate Error:', error);
    return res.status(500).json({ success: false, message: 'Gagal membuat template Excel.' });
  }
};

const importUsers = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'Pilih file Excel terlebih dahulu.' });
  }
  const extension = req.file.originalname.toLowerCase().split('.').pop();
  if (!['xlsx', 'xls'].includes(extension)) {
    return res.status(400).json({ success: false, message: 'File harus berformat .xlsx atau .xls.' });
  }

  let rows;
  let sheet;
  try {
    const workbook = xlsx.read(req.file.buffer, {
      type: 'buffer',
      cellHTML: false,
      sheetRows: 502,
    });
    sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (sheet && Object.keys(sheet).some((key) => key[0] !== '!' && sheet[key]?.f)) {
      return res.status(400).json({ success: false, message: 'Formula Excel tidak diizinkan pada file impor.' });
    }
    rows = sheet ? xlsx.utils.sheet_to_json(sheet, { defval: '', raw: true }) : [];
  } catch (error) {
    return res.status(400).json({ success: false, message: 'File Excel tidak dapat dibaca.' });
  }

  if (!rows.length) {
    return res.status(400).json({ success: false, message: 'Sheet pertama kosong atau hanya berisi header.' });
  }
  const fullRange = sheet?.['!fullref'] || sheet?.['!ref'];
  const fullRowCount = fullRange ? xlsx.utils.decode_range(fullRange).e.r : 0;
  if (rows.length > 500 || fullRowCount > 500) {
    return res.status(400).json({ success: false, message: 'Maksimal 500 akun per file.' });
  }

  const normalizedRows = rows.map((row) => {
    const normalized = Object.create(null);
    for (const [key, value] of Object.entries(row)) {
      normalized[String(key).trim().toLowerCase()] = value;
    }
    return normalized;
  });
  const emailsSeen = new Set();
  const identifiersSeen = new Set();
  const berhasil = [];
  const gagal = [];

  for (let index = 0; index < normalizedRows.length; index += 1) {
    const row = normalizedRows[index];
    const baris = index + 2;
    let account;
    try {
      if (typeof row.email !== 'string' || typeof row.password !== 'string' || typeof row.nama !== 'string') {
        throw new Error('Email, password, dan nama harus berupa teks.');
      }
      if (row.role === undefined || row.role === '') throw new Error('Role wajib diisi.');
      const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
      if (role === 'dosen' && typeof row.nip !== 'string') {
        throw new Error('NIP harus diformat sebagai teks di Excel.');
      }
      if (role === 'mahasiswa' && typeof row.nim !== 'string') {
        throw new Error('NIM harus diformat sebagai teks di Excel.');
      }
      account = normalizeAccount({
        ...row,
        role,
        nip: row.nip,
        nim: row.nim,
      });
      if (emailsSeen.has(account.email)) throw new Error(`Email '${account.email}' duplikat di dalam file.`);
      const identifier = `${account.role}:${account.role === 'dosen' ? account.nip : account.nim}`;
      if (identifiersSeen.has(identifier)) throw new Error('NIP/NIM duplikat di dalam file.');
      emailsSeen.add(account.email);
      identifiersSeen.add(identifier);
    } catch (error) {
      gagal.push({ baris, alasan: error.message });
      continue;
    }

    let conn;
    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const created = await createAccount(conn, account, req.user);
      await conn.commit();
      berhasil.push({ baris, email: created.email, role: created.role });
    } catch (error) {
      if (conn) await conn.rollback();
      if (error.code === 'ER_DUP_ENTRY') {
        gagal.push({ baris, alasan: 'Email atau NIP/NIM sudah terdaftar.' });
      } else {
        gagal.push({ baris, alasan: error.message || 'Gagal membuat akun.' });
      }
    } finally {
      if (conn) conn.release();
    }
  }

  return res.status(200).json({
    success: true,
    total: normalizedRows.length,
    berhasil_count: berhasil.length,
    gagal_count: gagal.length,
    berhasil,
    gagal,
  });
};

const resetUserPassword = async (req, res) => {
  try {
    const targetUserId = Number(req.params.id);
    if (!Number.isInteger(targetUserId) || targetUserId < 1) {
      return res.status(400).json({ success: false, message: 'ID pengguna tidak valid.' });
    }
    if (req.user.role === 'admin_prodi' && !req.user.managed_prodi_id && !req.user.managed_jurusan_id) {
      return res.status(403).json({ success: false, message: 'Akun admin belum memiliki cakupan program studi.' });
    }

    const scope = getProdiScope(req.user, 'p', 'j');
    const [users] = await pool.query(
      `SELECT u.id, u.email, u.role
       FROM users u
       LEFT JOIN dosen d ON d.user_id = u.id
       LEFT JOIN mahasiswa m ON m.user_id = u.id
       LEFT JOIN prodi p ON p.id = COALESCE(d.prodi_id, m.prodi_id)
       LEFT JOIN jurusan j ON j.id = p.jurusan_id
       WHERE u.id = ? AND u.role IN ('dosen', 'mahasiswa')
         AND u.campus_id = j.campus_id AND ${scope.sql}
       LIMIT 1`,
      [targetUserId, ...scope.params]
    );
    if (!users.length) {
      return res.status(404).json({ success: false, message: 'Akun tidak ditemukan atau di luar cakupan admin.' });
    }

    const temporaryPassword = crypto.randomBytes(12).toString('hex');
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    const [updateResult] = await pool.query(
      'UPDATE users SET password = ? WHERE id = ? AND role = ?',
      [passwordHash, targetUserId, users[0].role]
    );
    if (!updateResult.affectedRows) {
      return res.status(409).json({ success: false, message: 'Akun berubah atau sudah dihapus. Muat ulang daftar pengguna.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Password sementara berhasil dibuat. Salin dan sampaikan secara pribadi kepada pengguna.',
      data: { email: users[0].email, temporary_password: temporaryPassword },
    });
  } catch (error) {
    console.error('resetUserPassword Error:', error);
    return res.status(500).json({ success: false, message: 'Gagal mereset password pengguna.' });
  }
};

/**
 * DELETE /api/admin/users/:id
 * Menghapus pengguna (beserta profil terkait lewat cascade)
 */
const deleteUser = async (req, res) => {
  try {
    const targetUserId = Number(req.params.id);

    if (!targetUserId) {
      return res.status(400).json({
        success: false,
        message: 'ID pengguna tidak valid.',
      });
    }

    // Cegah admin menghapus dirinya sendiri
    if (targetUserId === req.user.id) {
      return res.status(400).json({
        success: false,
        message: 'Anda tidak dapat menghapus akun Anda sendiri.',
      });
    }

    const scope = getProdiScope(req.user, 'p', 'j');
    const [rows] = await pool.query(
      `SELECT u.id, u.email, u.role
       FROM users u
       JOIN dosen d ON d.user_id = u.id
       JOIN prodi p ON p.id = d.prodi_id
       JOIN jurusan j ON j.id = p.jurusan_id
       WHERE u.id = ? AND u.role = 'dosen' AND u.campus_id = j.campus_id AND ${scope.sql}
       UNION ALL
       SELECT u.id, u.email, u.role
       FROM users u
       JOIN mahasiswa m ON m.user_id = u.id
       JOIN prodi p ON p.id = m.prodi_id
       JOIN jurusan j ON j.id = p.jurusan_id
       WHERE u.id = ? AND u.role = 'mahasiswa' AND u.campus_id = j.campus_id AND ${scope.sql}
       LIMIT 1`,
      [targetUserId, ...scope.params, targetUserId, ...scope.params]
    );
    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Pengguna tidak ditemukan.',
      });
    }

    await pool.query('DELETE FROM users WHERE id = ?', [targetUserId]);

    return res.status(200).json({
      success: true,
      message: `Pengguna '${rows[0].email}' (${rows[0].role}) berhasil dihapus.`,
    });
  } catch (error) {
    console.error('deleteUser Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menghapus pengguna.',
      error: error.message,
    });
  }
};

module.exports = {
  getUsers,
  getProdiList,
  createUser,
  downloadUserTemplate,
  importUsers,
  resetUserPassword,
  deleteUser,
};
