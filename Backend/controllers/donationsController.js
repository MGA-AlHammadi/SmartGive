const donationService = require('../services/donationService');
const needService = require('../services/needService');
const userService = require('../services/userService');
const activityService = require('../services/activityService');
const reportService = require('../services/reportService');
const { getIO, getSocketIdByUserId } = require('../config/socket');

const mapFilesToUrls = (files = []) => files.slice(0, 5).map((file) => `/uploads/${file.filename}`);

const createDonation = async (req, res) => {
    try {
        const user = await userService.getUserById(req.user.id);

        if (!user || user.isCompany) {
            return res.status(403).json({ message: 'Nur Spender dürfen Spendenangebote erstellen' });
        }

        const {
            ngoNeedId,
            ngoUserId,
            itemName,
            category,
            gender,
            size,
            quantity,
            condition,
            country,
            city,
            notes
        } = req.body;

        let resolvedNgoUserId = ngoUserId || null;

        if (ngoNeedId) {
            const need = await needService.getNeedById(ngoNeedId);
            if (!need) {
                return res.status(404).json({ message: 'Bedarf nicht gefunden' });
            }

            const alreadyOffered = await donationService.getTotalOfferedForNeed(ngoNeedId);
            const remaining = need.quantity_needed - alreadyOffered;
            
            if (quantity > remaining) {
                return res.status(400).json({ 
                    message: alreadyOffered >= need.quantity_needed 
                        ? 'Dieser Bedarf ist bereits durch andere Spendenangebote gedeckt.'
                        : `Die Spendenmenge (${quantity}) überschreitet den verbleibenden Bedarf (${remaining}).` 
                });
            }

            resolvedNgoUserId = need.ngo_user_id;
        }

        const imageUrls = mapFilesToUrls(req.files);

        const donation = await donationService.createDonation({
            donorUserId: req.user.id,
            ngoNeedId: ngoNeedId || null,
            ngoUserId: resolvedNgoUserId,
            itemName,
            category,
            gender,
            size,
            quantity,
            condition,
            country,
            city,
            notes,
            imageUrls
        });

        await activityService.createActivity({
            userId: req.user.id,
            title: 'Spendenangebot erstellt',
            details: `${donation.item_name} wurde als Angebot gesendet.`
        });

        // Echtzeit-Benachrichtigung an die NGO
        if (resolvedNgoUserId) {
            const ngoSocketId = getSocketIdByUserId(resolvedNgoUserId);
            if (ngoSocketId) {
                getIO().to(ngoSocketId).emit('new_donation', {
                    message: `Nue Spende erhalten: ${donation.item_name}`,
                    donation
                });
            }
        }

        res.status(201).json({ message: 'Spendenangebot erstellt', donation });
    } catch (err) {
        console.error('Fehler beim Erstellen der Spende:', err);
        if (err.code === '23503') {
            return res.status(400).json({ message: 'Ungültige Verknüpfung: Bedarf oder NGO existiert nicht' });
        }
        if (err.code === '23514') {
            return res.status(400).json({ message: 'Ungültige Eingabedaten für die Spende' });
        }
        res.status(500).json({ message: err.message || 'Serverfehler' });
    }
};

const listMyDonations = async (req, res) => {
    try {
        const { search } = req.query;
        const donations = await donationService.listMyDonations(req.user.id, search);
        res.json({ donations });
    } catch (err) {
        console.error('Fehler beim Laden eigener Spenden:', err);
        res.status(500).json({ message: 'Serverfehler' });
    }
};

const listReceivedDonations = async (req, res) => {
    try {
        const user = await userService.getUserById(req.user.id);

        if (!user?.isCompany) {
            return res.status(403).json({ message: 'Nur NGOs dürfen empfangene Spenden sehen' });
        }

        const { search } = req.query;
        const donations = await donationService.listReceivedDonations(req.user.id, search);
        res.json({ donations });
    } catch (err) {
        console.error('Fehler beim Laden empfangener Spenden:', err);
        res.status(500).json({ message: 'Serverfehler' });
    }
};

const generateDonationReport = (req, res) => {
    const donationId = req.params.id;
    console.log(`[PDF] Request für Spende ${donationId} empfangen`);

    donationService.getDonationFullDetails(donationId)
        .then(donation => {
            if (!donation) {
                return res.status(404).json({ message: 'Spende nicht gefunden' });
            }

            const doc = reportService.generateDonationPDF(donation);
            
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename=SmartGive_Spende_${donationId}.pdf`);

            doc.pipe(res);
            doc.end();
            console.log(`[PDF] Stream gestartet für ${donationId}`);
        })
        .catch(err => {
            console.error('[PDF] Fehler:', err);
            if (!res.headersSent) {
                res.status(500).json({ message: 'Serverfehler beim PDF' });
            }
        });
};

const updateDonationStatus = async (req, res) => {
    try {
        const { status } = req.body;
        const donationId = req.params.id;
        const allowedStatuses = ['accepted', 'rejected', 'in_transit', 'delivered', 'cancelled'];

        // 1. Validierung des Status
        if (!status || !allowedStatuses.includes(status)) {
            return res.status(400).json({ message: 'Ungültiger Spendenstatus' });
        }

        const user = await userService.getUserById(req.user.id);
        if (!user?.isCompany) {
            return res.status(403).json({ message: 'Nur NGOs dürfen den Spendenstatus ändern' });
        }

        const donation = await donationService.getDonationById(donationId);
        if (!donation) {
            return res.status(404).json({ message: 'Spende nicht gefunden' });
        }

        // 2. Zugriffsberechtigungen prüfen
        if (donation.ngo_user_id && donation.ngo_user_id !== req.user.id) {
            return res.status(403).json({ message: 'Kein Zugriff auf diese Spende' });
        }

        const isPublicOffer = !donation.ngo_user_id && !donation.ngo_need_id;
        if (isPublicOffer && status === 'rejected') {
            return res.status(400).json({ message: 'Öffentliche Angebote können nur angenommen werden' });
        }

        // 3. Status aktualisieren
        const updatedDonation = await donationService.updateDonationStatus(donationId, status, req.user.id);

        // 4. Aktivitäten protokollieren (ausgelagertes Hilfsprogramm zur Senkung der Komplexität)
        await notifyDonationActivity(req.user.id, donation, status);

        res.json({ message: 'Spendenstatus aktualisiert', donation: updatedDonation });
    } catch (err) {
        console.error('Fehler beim Aktualisieren des Spendenstatus:', err);
        res.status(500).json({ message: 'Serverfehler' });
    }
};

/**
 * Hilfsfunktion zur Erstellung von Aktivitäten für NGO und Spender.
 */
const notifyDonationActivity = async (actingUserId, donation, status) => {
    await activityService.createActivity({
        userId: actingUserId,
        title: 'Spendenstatus geändert',
        details: `Du hast die Spende "${donation.item_name}" als "${status}" markiert.`
    });

    const statusMap = {
        accepted: {
            title: 'Spende angenommen!',
            details: `Deine Spende "${donation.item_name}" wurde von der NGO akzeptiert.`
        },
        delivered: {
            title: 'Spende erfolgreich erhalten!',
            details: `Deine Spende "${donation.item_name}" wurde als erhalten markiert. Herzlichen Dank!`
        },
        rejected: {
            title: 'Spende abgelehnt',
            details: `Deine Spende "${donation.item_name}" wurde leider abgelehnt.`
        }
    };

    const notification = statusMap[status] || {
        title: 'Spendenstatus aktualisiert',
        details: `Der Status deiner Spende "${donation.item_name}" wurde auf "${status}" geändert.`
    };

    await activityService.createActivity({
        userId: donation.donor_user_id,
        title: notification.title,
        details: notification.details
    });
};


const updateDonationByOwner = async (req, res) => {
    try {
        const user = await userService.getUserById(req.user.id);

        if (!user || user.isCompany) {
            return res.status(403).json({ message: 'Nur Spender dürfen eigene Spenden bearbeiten' });
        }

        const donation = await donationService.getDonationById(req.params.id);
        if (!donation || donation.donor_user_id !== req.user.id) {
            return res.status(404).json({ message: 'Spende nicht gefunden oder kein Zugriff' });
        }

        if (donation.status === 'rejected') {
            return res.status(403).json({ message: 'Abgelehnte Spendenangebote können nicht mehr bearbeitet werden' });
        }

        // Validierung der Menge, falls sie geändert wird und ein Bedarf verknüpft ist
        if (donation.ngo_need_id && req.body.quantity) {
            const need = await needService.getNeedById(donation.ngo_need_id);
            if (need) {
                const newQuantity = Number(req.body.quantity);
                const alreadyOfferedByOthers = await donationService.getTotalOfferedForNeed(donation.ngo_need_id, donation.id);
                
                const remaining = need.quantity_needed - alreadyOfferedByOthers;
                if (newQuantity > remaining) {
                    return res.status(400).json({ 
                        message: `Die neue Menge (${newQuantity}) überschreitet den verbleibenden Bedarf (${remaining}).` 
                    });
                }
            }
        }

        const imageUrls = req.files?.length ? mapFilesToUrls(req.files) : null;

        const updatedDonation = await donationService.updateDonationByOwner(req.params.id, req.user.id, {
            ...req.body,
            imageUrls
        });

        if (!updatedDonation) {
            return res.status(404).json({ message: 'Spende nicht gefunden oder kein Zugriff' });
        }

        await activityService.createActivity({
            userId: req.user.id,
            title: 'Spendenangebot aktualisiert',
            details: `${updatedDonation.item_name} wurde bearbeitet.`
        });

        res.json({ message: 'Spende aktualisiert', donation: updatedDonation });
    } catch (err) {
        console.error('Fehler beim Bearbeiten der Spende:', err);
        res.status(500).json({ message: 'Serverfehler' });
    }
};

const deleteDonationByOwner = async (req, res) => {
    try {
        const user = await userService.getUserById(req.user.id);

        if (!user || user.isCompany) {
            return res.status(403).json({ message: 'Nur Spender dürfen eigene Spenden löschen' });
        }

        const deletedDonation = await donationService.deleteDonationByOwner(req.params.id, req.user.id);
        if (!deletedDonation) {
            return res.status(404).json({ message: 'Spende nicht gefunden oder kein Zugriff' });
        }

        await activityService.createActivity({
            userId: req.user.id,
            title: 'Spendenangebot gelöscht',
            details: 'Ein eigenes Spendenangebot wurde entfernt.'
        });

        res.json({ message: 'Spende gelöscht' });
    } catch (err) {
        console.error('Fehler beim Löschen der Spende:', err);
        res.status(500).json({ message: 'Serverfehler' });
    }
};

module.exports = {
    createDonation,
    listMyDonations,
    listReceivedDonations,
    generateDonationReport,
    updateDonationStatus,
    updateDonationByOwner,
    deleteDonationByOwner
};
