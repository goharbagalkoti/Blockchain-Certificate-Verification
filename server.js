
require('dotenv').config();

const express = require('express');
const bodyParser = require('body-parser');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { Web3 } = require('web3');
const bcrypt = require('bcrypt');

const app = express();
const PORT = process.env.PORT || 3000;
const SALT_ROUNDS = 10;

app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(bodyParser.urlencoded({ extended: true }));

// BLOCKCHAIN CONFIGURATION
// No private key is stored or used.

const GANACHE_URL =
    process.env.GANACHE_URL || 'http://127.0.0.1:7545';

const CONTRACT_ADDRESS = process.env.CONTRACT_ADDRESS;
const ADMIN_WALLET = process.env.ADMIN_WALLET;

const web3 = new Web3(GANACHE_URL);

if (!CONTRACT_ADDRESS || !web3.utils.isAddress(CONTRACT_ADDRESS)) {
    throw new Error('Invalid CONTRACT_ADDRESS in .env');
}

if (!ADMIN_WALLET || !web3.utils.isAddress(ADMIN_WALLET)) {
    throw new Error('Invalid ADMIN_WALLET in .env');
}

let registryContract;

const abiPath = path.join(
    __dirname,
    'build/contracts/CertificateRegistry.json'
);

const CertificateRegistryABI = require(abiPath).abi;

registryContract = new web3.eth.Contract(
    CertificateRegistryABI,
    CONTRACT_ADDRESS
);

console.log('[Web3] Contract loaded successfully.');

// DATABASE
const STUDENT_DB_PATH = path.join(__dirname, 'student_db.json');

let studentDB = {};

function loadStudents() {
    try {
        if (fs.existsSync(STUDENT_DB_PATH)) {
            const data = fs.readFileSync(STUDENT_DB_PATH, 'utf8');
            studentDB = data ? JSON.parse(data) : {};
        } else {
            fs.writeFileSync(
                STUDENT_DB_PATH,
                JSON.stringify({}),
                'utf8'
            );
        }

        console.log('[DB] Student database loaded.');

    } catch (error) {
        console.error('[DB] Database loading error:', error);
        studentDB = {};
    }
}

function saveStudents() {
    fs.writeFileSync(
        STUDENT_DB_PATH,
        JSON.stringify(studentDB, null, 4),
        'utf8'
    );
}

loadStudents();

// FILE UPLOAD CONFIGURATION
const storage = multer.diskStorage({

    destination: (req, file, cb) => {

        const certsDir = path.join(__dirname, 'public/certificates');
        const imgsDir = path.join(__dirname, 'public/imgs');

        const qrDir = path.join(
            __dirname,
            'public/imgs/qrcodes'
        );

        [certsDir, imgsDir, qrDir].forEach(dir => {
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
        });

        if (file.fieldname === 'pdfFile') {
            cb(null, certsDir);
        } else if (file.fieldname === 'studentPhoto') {
            cb(null, imgsDir);
        } else {
            cb(new Error('Invalid upload field.'));
        }
    },

    filename: (req, file, cb) => {
        cb(
            null,
            Date.now() + '-' +
            file.originalname.replace(/ /g, '_')
        );
    }
});

const upload = multer({ storage });

// SHA-256 FILE HASHING
function hashFile(filePath) {

    return new Promise((resolve, reject) => {

        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);

        stream.on('error', reject);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

// CREATE STUDENT ACCOUNT
app.post('/api/admin/create-student-account', async (req, res) => {

    const {
        rollNumber,
        mailId,
        password,
        studentName,
        studentClass,
        department,
        yearOfPass,
        percentage
    } = req.body;

    if (!rollNumber || !mailId || !password || !studentName) {
        return res.status(400).json({
            success: false,
            message: 'Missing required student details.'
        });
    }

    if (studentDB[rollNumber]) {
        return res.status(409).json({
            success: false,
            message: 'Student already exists.'
        });
    }

    try {

        const hashedPassword = await bcrypt.hash(
            password,
            SALT_ROUNDS
        );

        studentDB[rollNumber] = {
            mailId,
            hashedPassword,
            studentName,
            studentClass: studentClass || 'N/A',
            department: department || 'N/A',
            yearOfPass: yearOfPass
                ? parseInt(yearOfPass)
                : 'N/A',
            percentage: percentage || 'N/A',
            certificates: []
        };

        saveStudents();

        res.json({
            success: true,
            message: 'Student account created successfully.'
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: 'Failed to create student account.'
        });
    }
});

// ISSUE CERTIFICATE
app.post(
    '/api/admin/issue-certificate',
    upload.fields([
        { name: 'pdfFile', maxCount: 1 },
        { name: 'studentPhoto', maxCount: 1 }
    ]),
    async (req, res) => {

        if (
            !req.files ||
            !req.files.pdfFile ||
            !req.files.studentPhoto
        ) {
            return res.status(400).json({
                success: false,
                message: 'Upload PDF and student photo.'
            });
        }

        const { studentId } = req.body;

        if (!studentDB[studentId]) {
            return res.status(404).json({
                success: false,
                message: 'Register student account first.'
            });
        }

        const pdfPath = req.files.pdfFile[0].path;
        const photoPath = req.files.studentPhoto[0].path;

        const qrDir = path.join(
            __dirname,
            'public/imgs/qrcodes'
        );

        const qrFilename =
            `${studentId}-${Date.now()}.png`;

        const qrPath = path.join(qrDir, qrFilename);

        try {

            const hashHex = await hashFile(pdfPath);
            const certHash = '0x' + hashHex;

            await QRCode.toFile(qrPath, certHash);

            // Ganache sends the transaction using its unlocked account.
            // No private key is required.
            const receipt = await registryContract.methods
                .issueCertificate(certHash, studentId)
                .send({
                    from: ADMIN_WALLET,
                    gas: 6721975
                });

            const pdfPublicPath = path.relative(
                path.join(__dirname, 'public'),
                pdfPath
            );

            const photoPublicPath = path.relative(
                path.join(__dirname, 'public'),
                photoPath
            );

            studentDB[studentId].certificates.push({

                certificateHash: certHash,

                pdfFilePath:
                    '/' + pdfPublicPath.replace(/\\/g, '/'),

                photoFilePath:
                    '/' + photoPublicPath.replace(/\\/g, '/'),

                qrCodePath:
                    `/imgs/qrcodes/${qrFilename}`,

                blockchainTxHash: receipt.transactionHash,

                issueTimestamp: new Date().toISOString()
            });

            saveStudents();

            res.json({
                success: true,
                message: 'Certificate issued successfully.',
                hash: certHash,
                txHash: receipt.transactionHash,
                qrCodePath: `/imgs/qrcodes/${qrFilename}`
            });

        } catch (error) {

            console.error('Certificate Issuance Error:', error);

            res.status(500).json({
                success: false,
                message: error.message
            });
        }
    }
);

// STUDENT LOGIN
app.post('/api/student/login', async (req, res) => {

    const { rollNumber, password } = req.body;

    if (!rollNumber || !password) {
        return res.status(400).json({
            success: false,
            message: 'Roll Number and password are required.'
        });
    }

    const studentRecord = studentDB[rollNumber];

    if (!studentRecord) {
        return res.status(404).json({
            success: false,
            message: 'Student account not found.'
        });
    }

    try {

        const isMatch = await bcrypt.compare(
            password,
            studentRecord.hashedPassword
        );

        if (isMatch) {

            res.json({
                success: true,
                message: 'Login successful.',
                rollNumber,
                studentName: studentRecord.studentName
            });

        } else {

            res.status(401).json({
                success: false,
                message: 'Invalid login details.'
            });
        }

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: 'Login error.'
        });
    }
});

// GET STUDENT CERTIFICATES
app.get(
    '/api/student/certificates/:rollNumber',
    async (req, res) => {

        const rollNumber = req.params.rollNumber;

        try {

            const studentRecord = studentDB[rollNumber];

            if (!studentRecord) {
                return res.status(404).json({
                    success: false,
                    message: 'Student not found.'
                });
            }

            const safeCertificates =
                (studentRecord.certificates || []).map(cert => ({

                    id: cert.certificateHash,
                    name: studentRecord.studentName,
                    pdfDownloadUrl: cert.pdfFilePath,
                    photoFilePath: cert.photoFilePath,
                    qrCodePath: cert.qrCodePath,
                    blockchainTxHash: cert.blockchainTxHash,
                    issueTimestamp: cert.issueTimestamp,
                    department: studentRecord.department,
                    yearOfPass: studentRecord.yearOfPass,
                    studentClass: studentRecord.studentClass,
                    percentage: studentRecord.percentage
                }));

            res.json({

                success: true,

                profile: {
                    rollNumber,
                    name: studentRecord.studentName,
                    department: studentRecord.department,
                    yearOfPass: studentRecord.yearOfPass,
                    class: studentRecord.studentClass,
                    percentage: studentRecord.percentage,
                    mailId: studentRecord.mailId
                },

                certificates: safeCertificates
            });

        } catch (error) {

            console.error(error);

            res.status(500).json({
                success: false,
                message: 'Failed to retrieve certificates.'
            });
        }
    }
);

// ADMIN: GET ALL RECORDS
app.get('/api/admin/all-records', async (req, res) => {

    try {

        const records = Object.entries(studentDB).map(
            ([rollNumber, student]) => {

                const { hashedPassword, ...safeData } = student;

                return {
                    ...safeData,
                    rollNumber
                };
            }
        );

        res.json({
            success: true,
            records
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: 'Failed to retrieve records.'
        });
    }
});

// VERIFY CERTIFICATE
app.post('/api/verifier/verify-hash', async (req, res) => {

    const { certificateHash } = req.body;

    if (
        !certificateHash ||
        certificateHash.length !== 66 ||
        !certificateHash.startsWith('0x')
    ) {
        return res.status(400).json({
            success: false,
            message: 'Invalid certificate hash.'
        });
    }

    try {

        const details = await registryContract.methods
            .getCertificateDetails(certificateHash)
            .call();

        const {
            issuer,
            timestamp,
            isValid,
            studentId
        } = details;

        let status = 'INVALID';
        let dbDetails = null;

        if (
            issuer !==
            '0x0000000000000000000000000000000000000000'
            && isValid
        ) {

            status = 'VALID';

            const studentRecord = studentDB[studentId];

            if (studentRecord) {

                const cert =
                    (studentRecord.certificates || []).find(
                        c => c.certificateHash === certificateHash
                    );

                dbDetails = {

                    studentId,
                    studentName: studentRecord.studentName,
                    department: studentRecord.department,
                    yearOfPass: studentRecord.yearOfPass,

                    issueDate: new Date(
                        Number(timestamp) * 1000
                    ).toLocaleString(),

                    pdfDownloadUrl: cert
                        ? cert.pdfFilePath
                        : 'N/A',

                    photoFilePath: cert
                        ? cert.photoFilePath
                        : 'N/A'
                };
            }
        }

        res.json({

            success: true,

            status,

            blockchainDetails: {
                issuer,
                timestamp: timestamp.toString(),
                isValid,
                studentId
            },

            metadata: dbDetails
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: 'Certificate verification failed.'
        });
    }
});

// START SERVER
app.listen(PORT, () => {

    console.log(
        `Server running at http://localhost:${PORT}`
    );

    console.log(
        `Public files: ${path.join(__dirname, 'public')}`
    );
});
