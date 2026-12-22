import express from "express";
import mongoose from "mongoose";
import DailyMenu from "../models/Menu.js";
import Review from "../models/Review.js";
import MenuItem from "../models/MenuItem.js";
import DiningHall from "../models/DiningHall.js";
import { requireAuth } from "../authentication/requireAuth.js";
import { PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import multer from "multer";
import crypto from "crypto";
import 'dotenv/config';
import r2 from '../services/r2.js';

const router = express.Router();

const pacificDateFormatter = new Intl.DateTimeFormat("en-CA", {
	timeZone: "America/Los_Angeles",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
});

function getPacificDate(daysOffset = 0) {
	const dateParts = pacificDateFormatter.formatToParts(new Date()).reduce((parts, part) => {
		if (part.type !== "literal") {
			parts[part.type] = Number(part.value);
		}
		return parts;
	}, {});

	const date = new Date(Date.UTC(
		dateParts.year,
		dateParts.month - 1,
		dateParts.day + daysOffset,
		12
	));

	return pacificDateFormatter.format(date);
}

const toObjectId = (value) => {
	if (!value || !mongoose.Types.ObjectId.isValid(value)) {
		return null;
	}

	return new mongoose.Types.ObjectId(String(value));
};

const roundAverageRating = (rating) => Math.round(Number(rating) * 10) / 10;

async function getAverageRatingMap(itemIds) {
	const uniqueObjectIds = [...new Set(itemIds.map(toObjectId).filter(Boolean).map((id) => String(id)))].map(
		(id) => new mongoose.Types.ObjectId(id)
	);

	if (!uniqueObjectIds.length) {
		return {};
	}

	const aggregates = await Review.aggregate([
		{ $match: { itemId: { $in: uniqueObjectIds } } },
		{
			$group: {
				_id: "$itemId",
				averageRating: { $avg: "$rating" },
			},
		},
	]);

	return aggregates.reduce((ratingMap, entry) => {
		ratingMap[String(entry._id)] = roundAverageRating(entry.averageRating);
		return ratingMap;
	}, {});
}

// Shape review documents for the existing CommentDrawer UI.
const mapReviewForDrawer = (review, author = null) => ({
	id: review._id,
	userId: author
		? { _id: author._id, profileImageURL: author.profileImageURL }
		: review.userId,
	user: review.user,
	date: review.date,
	review: review.text,
	rating: review.rating,
	likes: review.likes,
	dislikes: review.dislikes,
	likedBy: (review.likedBy || []).map((id) => String(id)),
	dislikedBy: (review.dislikedBy || []).map((id) => String(id)),
	imageUrl: review.imageUrl || null,
	photos: review.imageUrl ? [review.imageUrl] : [],
});

// Return the daily menus for a hall, optionally filtered by date.
router.get("/menus/:hallSlug", async (req, res, next) => {
	try {
		const { hallSlug } = req.params;
		const requestedDate = typeof req.query.date === "string" && req.query.date
			? req.query.date
			: null;
		const today = getPacificDate();
		let date = requestedDate || today;
		let usedFallback = false;

		if (!hallSlug) {
			return res.status(400).json({ message: "Hall slug is required." });
		}

		// Fetch only what the UI needs and populate item names/ratings.
		let menus = await DailyMenu.find({ hallName: hallSlug, date })
			.select("mealType stations")
			.populate({
				path: "stations.items",
				select: "name averageRating",
			})
			.lean();

		// Only the default request falls back; explicit date requests stay exact.
		if (!menus.length && !requestedDate) {
			date = getPacificDate(-1);
			usedFallback = true;
			menus = await DailyMenu.find({ hallName: hallSlug, date })
				.select("mealType stations")
				.populate({
					path: "stations.items",
					select: "name averageRating",
				})
				.lean();
		}

		if (!menus.length) {
			return res.status(404).json({ message: "Menu not found for today or yesterday." });
		}

		// Get all unique item IDs to compute their ratings on-the-fly
		// This ensures accurate averages even if the database cache is out of sync.
		const itemIds = [];
		menus.forEach((menu) => {
			menu.stations.forEach((station) => {
				station.items.forEach((item) => {
					if (item && item._id) {
						itemIds.push(item._id);
					}
				});
			});
		});

		const ratingMap = await getAverageRatingMap(itemIds);

		// Normalize the response shape for the frontend render loop.
		const meals = menus.map((menu) => ({
			mealType: menu.mealType,
			stations: menu.stations.map((station) => ({
				stationName: station.stationName,
				items: station.items.filter(item => item != null).map((item) => ({
					id: item._id,
					name: item.name,
					averageRating: ratingMap[item._id.toString()] ?? item.averageRating ?? 0,
				})),
			})),
		}));

		res.set("Cache-Control", "no-store");
		return res.json({ date, hallSlug, meals, usedFallback });
	} catch (error) {
		return next(error);
	}
});

// Fetch reviews for a menu item and normalize them to the frontend's existing shape.
async function getReviews(id, idField, req, res, next) {
	try {
		if (!id || !mongoose.Types.ObjectId.isValid(id)) {
			return res.status(400).json({ message: "Valid id is required." });
		}

		const reviews = await Review.find({ [idField]: id })
			.populate('userId', 'profileImageURL')
			.sort({ date: -1 })
			.lean();

		return res.json({
			reviews: reviews.map((review) => mapReviewForDrawer(review)),
			photos: reviews
				.filter((review) => review.imageUrl)
				.map((review) => ({
					path: review.imageUrl,
					userId: review.userId,
					date: review.date,
				})),
		});
	} catch (error) {
		return next(error);
	}
}

// Separate endpoints for fetching reviews for menu items vs dining halls
router.get("/items/:itemId/reviews", (req, res, next) =>
	getReviews(req.params.itemId, "itemId", req, res, next)
);
router.get("/halls/:hallId/reviews", (req, res, next) =>
	getReviews(req.params.hallId, "hallId", req, res, next)
);

// Recalculate cached review statistics after a review changes.
async function updateReviewStats(id, idField) {
	try {
		const objectId = toObjectId(id);
		if (!objectId) {
			return;
		}

		const [result] = await Review.aggregate([
			{ $match: { [idField]: objectId } },
			{
				$group: {
					_id: null,
					averageRating: { $avg: "$rating" },
					reviewCount: { $sum: 1 },
				},
			},
		]);

		const averageRating = result ? roundAverageRating(result.averageRating) : 0;
		const reviewCount = result?.reviewCount || 0;
		const stats = { averageRating, reviewCount };

		if (idField === "itemId") {
			await MenuItem.findByIdAndUpdate(id, stats);
		} else if (idField === "hallId") {
			await DiningHall.findByIdAndUpdate(id, stats);
		}
	} catch (error) {
		console.error(`Failed to update review stats for ${idField} ${id}:`, error);
	}
}

async function updateDiningHallTotalReviewCount(hallSlug) {
	const hall = await DiningHall.findOne({ slug: hallSlug }).select("_id").lean();
	if (!hall) {
		return;
	}

	const menuItemIds = await MenuItem.find({ hallName: hallSlug }).distinct("_id");
	const totalReviewCount = await Review.countDocuments({
		$or: [
			{ hallId: hall._id },
			{ itemId: { $in: menuItemIds } },
		],
	});

	await DiningHall.findByIdAndUpdate(hall._id, { totalReviewCount });
}


const uploadImage = async (file) => {
	if (!file) {
		throw new Error("No file provided.");
	}
	// Generate a unique filename using UUID and preserve the original file extension
	const ext = file.originalname.split(".").pop();
	const key = `reviews/${crypto.randomUUID()}.${ext}`;

	// Upload file to R2
	await r2.send(new PutObjectCommand({
		Bucket: process.env.R2_BUCKET_NAME,
		Key: key,
		Body: file.buffer,
		ContentType: file.mimetype,
	}));

	// Build the public URL to access the uploaded image
	const url = `${process.env.R2_PUBLIC_URL}/${key}`;
	return { url, key };
};
const deleteImage = async (key) => {
	if (!key) return;
	await r2.send(new DeleteObjectCommand({
		Bucket: process.env.R2_BUCKET_NAME,
		Key: key,
	}));
};
// Configure multer to hold uploaded files in memory and limit file size to 5MB
const upload = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
});
// Create a new review for a menu item.
async function createReview(id, idField, req, res, next) {
	if (!id || !mongoose.Types.ObjectId.isValid(id)) {
		return res.status(400).json({ message: "Valid id is required." });
	}
	try {
		const text = String(req.body.text || "").trim();
		const rating = Number(req.body.rating);
		if (!Number.isFinite(rating) || rating < 0.5 || rating > 5) {
			return res.status(400).json({ message: "Rating must be between 0.5 and 5." });
		}
		const user = req.user.username;
		const userId = req.user.id || req.user._id;
		const { url: newImageUrl, key: newImageKey } = req.file ? await uploadImage(req.file) : { url: null, key: null };

		let created;
		try {
			created = await Review.create({
				[idField]: id,  // either "itemId" or "hallId"
				user, userId, rating, text, imageUrl: newImageUrl,
				date: new Date(),
			});
		} catch (dbError) {
			try {
				if (newImageKey) {
					await deleteImage(newImageKey);
				}
			} catch (cleanupError) {
				console.error("Failed to delete newly uploaded image:", cleanupError);
			}
			throw dbError;
		}

		try {
			await updateReviewStats(id, idField);
			if (idField === "itemId") {
				const item = await MenuItem.findById(id).select("hallName").lean();
				if (item) {
					await updateDiningHallTotalReviewCount(item.hallName);
				}
			} else if (idField === "hallId") {
				const hall = await DiningHall.findById(id).select("slug").lean();
				if (hall) {
					await updateDiningHallTotalReviewCount(hall.slug);
				}
			}
		} catch (error) {
			console.error("Failed to update review stats or dining hall total review count:", error);
		}

		return res.status(201).json({ review: mapReviewForDrawer(created, req.user) });
	} catch (error) {
		console.error("Error creating review:", error);
		return res.status(500).json({ message: "Error creating review." });
	}
}
// Separate endpoints for uploading reviews for menu items vs dining halls
router.post("/items/:itemId/reviews", requireAuth, upload.single("image"), (req, res, next) =>
	createReview(req.params.itemId, "itemId", req, res, next)
);
router.post("/halls/:hallId/reviews", requireAuth, upload.single("image"), (req, res, next) =>
	createReview(req.params.hallId, "hallId", req, res, next)
);


async function updateReview(id, idField, reviewId, req, res, next) {
	try {
		if (!id || !mongoose.Types.ObjectId.isValid(id)) {
			return res.status(400).json({ message: "Valid id is required." });
		}
		if (!reviewId || !mongoose.Types.ObjectId.isValid(reviewId)) {
			return res.status(400).json({ message: "Valid review id is required." });
		}

		const text = String(req.body.text || "").trim();
		const rating = Number(req.body.rating);
		if (!Number.isFinite(rating) || rating < 0.5 || rating > 5) {
			return res.status(400).json({ message: "Rating must be between 0.5 and 5." });
		}

		// Fetch the old review first to check if review exists and we know what image to delete
		const userId = req.user.id;
		const oldReview = await Review.findOne({ _id: reviewId, [idField]: id, userId });
		if (!oldReview) {
			return res.status(404).json({ message: "Review not found or you are not the owner." });
		}
		const oldImageUrl = oldReview.imageUrl;

		const { url: newImageUrl, key: newImageKey } = req.file ? await uploadImage(req.file) : { url: null, key: null };
		const update = { text, rating, date: new Date() };
		if (newImageUrl) {
			update.imageUrl = newImageUrl;
		}
		let review;
		try {
			review = await Review.findOneAndUpdate(
				{ _id: reviewId, [idField]: id, userId: userId }, // users can only edit their own reviews
				update,
				{ returnDocument: "after", runValidators: true }
			);
		} catch (dbError) {
			try {
				if (newImageKey) {
					await deleteImage(newImageKey);
				}
			} catch (cleanupError) {
				console.error("Failed to delete newly uploaded image:", cleanupError);
			}
			throw dbError;
		}
		if (!review) {
			try {
				if (newImageKey) {
					await deleteImage(newImageKey);
				}
			} catch (cleanupError) {
				console.error("Failed to delete newly uploaded image:", cleanupError);
			}
			return res.status(404).json({ message: "Review not found." });
		}

		// Delete the old image from R2 if it exists and a new one is being uploaded
		if (update.imageUrl && oldImageUrl && update.imageUrl !== oldImageUrl) {
			try {
				const key = oldImageUrl.replace(`${process.env.R2_PUBLIC_URL}/`, "");
				await r2.send(new DeleteObjectCommand({
					Bucket: process.env.R2_BUCKET_NAME,
					Key: key,
				}));
			}
			catch (cleanupError) {
				console.error("Failed to delete old image:", cleanupError);
			}
		}

		try {
			await updateReviewStats(id, idField);
		} catch (error) {
			console.error("Failed to update review stats or dining hall total review count:", error);
		}

		return res.json({ review: mapReviewForDrawer(review, req.user) });
	} catch (error) {
		return res.status(500).json({ message: "Error updating review." });
	}
}
// Separate endpoints for updating reviews for menu items vs dining halls
router.put("/items/:itemId/reviews/:reviewId", requireAuth, upload.single("image"), (req, res, next) =>
	updateReview(req.params.itemId, "itemId", req.params.reviewId, req, res, next)
);
router.put("/halls/:hallId/reviews/:reviewId", requireAuth, upload.single("image"), (req, res, next) =>
	updateReview(req.params.hallId, "hallId", req.params.reviewId, req, res, next)
);

// Increment like/dislike counts for a review and return the updated review.
async function reactToReview(id, idField, reviewId, req, res, next) {
	try {
		if (!id || !mongoose.Types.ObjectId.isValid(id)) {
			return res.status(400).json({ message: "Valid id is required." });
		}
		if (!reviewId || !mongoose.Types.ObjectId.isValid(reviewId)) {
			return res.status(400).json({ message: "Valid review id is required." });
		}

		const reaction = String(req.body?.reaction || "").toLowerCase();
		if (reaction !== "like" && reaction !== "dislike") {
			return res.status(400).json({ message: "Reaction must be either 'like' or 'dislike'." });
		}

		const review = await Review.findOne({ _id: reviewId, [idField]: id });

		if (!review) {
			return res.status(404).json({ message: "Review not found." });
		}

		// User review interaction (like/dislike)
		// Ensure the user can only like/dislike once and can toggle their reaction.
		const userId = String(req.user.id || req.user.userId || req.user._id);
		review.likedBy = Array.isArray(review.likedBy) ? review.likedBy : [];
		review.dislikedBy = Array.isArray(review.dislikedBy) ? review.dislikedBy : [];

		const hasLiked = review.likedBy.some((idValue) => String(idValue) === userId);
		const hasDisliked = review.dislikedBy.some((idValue) => String(idValue) === userId);

		if (reaction === "like") {
			if (hasLiked) {
				review.likedBy = review.likedBy.filter((idValue) => String(idValue) !== userId);
			} else {
				review.likedBy.push(userId);
				if (hasDisliked) {
					review.dislikedBy = review.dislikedBy.filter((idValue) => String(idValue) !== userId);
				}
			}
		} else if (reaction === "dislike") {
			if (hasDisliked) {
				review.dislikedBy = review.dislikedBy.filter((idValue) => String(idValue) !== userId);
			} else {
				review.dislikedBy.push(userId);
				if (hasLiked) {
					review.likedBy = review.likedBy.filter((idValue) => String(idValue) !== userId);
				}
			}
		}

		// Keep numeric counters in sync for quick UI display and backwards compatibility.
		review.likes = review.likedBy.length;
		review.dislikes = review.dislikedBy.length;

		await review.save();

		return res.json({ review: mapReviewForDrawer(review, req.user) });
	} catch (error) {
		return next(error);
	}
}

router.post("/items/:itemId/reviews/:reviewId/reactions", requireAuth, (req, res, next) =>
	reactToReview(req.params.itemId, "itemId", req.params.reviewId, req, res, next)
);
router.post("/halls/:hallId/reviews/:reviewId/reactions", requireAuth, (req, res, next) =>
	reactToReview(req.params.hallId, "hallId", req.params.reviewId, req, res, next)
);

// Return unique menu items of all time for each dining hall
router.get("/items/:hallSlug", async (req, res, next) => {
	try {
		const { hallSlug } = req.params;

		if (!hallSlug) {
			return res.status(400).json({ message: "Hall slug is required." });
		}

		// get all unique menu items
		const items = await MenuItem.find({ hallName: hallSlug })
			.select("name averageRating reviewCount dateAdded lastSeen")
			.sort({ name: 1 })
			.lean();

		if (!items.length) {
			return res.status(404).json({ message: "Menu items not found." });
		}

		const itemIds = items.map((item) => item._id);
		const ratingMap = await getAverageRatingMap(itemIds);

		res.set("Cache-Control", "no-store");
		return res.json({
			hallSlug,
			items: items.map((item) => ({
				id: item._id,
				name: item.name,
				averageRating: ratingMap[item._id.toString()] ?? item.averageRating ?? 0,
				reviewCount: item.reviewCount || 0,
				dateAdded: item.dateAdded,
				lastSeen: item.lastSeen,
			})),
		});
	} catch (error) {
		return next(error);
	}
});

async function deleteReview(id, idField, reviewId, req, res, next) {
	try {
		if (!id || !mongoose.Types.ObjectId.isValid(id)) {
			return res.status(400).json({ message: "Valid id is required." });
		}

		if (!reviewId || !mongoose.Types.ObjectId.isValid(reviewId)) {
			return res.status(400).json({ message: "Valid review id is required." });
		}

		const userId = req.user.id || req.user._id;
		const review = await Review.findOneAndDelete({
			_id: reviewId,
			[idField]: id,
			userId,
		});

		if (!review) {
			return res.status(404).json({
				message: "Review not found or you do not have permission to delete it.",
			});
		}

		// delete image from R2 if it exists
		if (review.imageUrl) {
			try {
				const key = review.imageUrl.replace(`${process.env.R2_PUBLIC_URL}/`, "");
				await deleteImage(key);
			} catch (cleanupError) {
				console.error("Review deleted, but image cleanup failed:", cleanupError);
			}
		}

		await updateReviewStats(id, idField);
		if (idField === "itemId") {
			const item = await MenuItem.findById(id).select("hallName").lean();
			if (item) {
				await updateDiningHallTotalReviewCount(item.hallName);
			}
		} else if (idField === "hallId") {
			const hall = await DiningHall.findById(id).select("slug").lean();
			if (hall) {
				await updateDiningHallTotalReviewCount(hall.slug);
			}
		}

		return res.json({ message: "Review deleted successfully.", reviewId });
	} catch (error) {
		return next(error);
	}
}

// Separate endpoints for deleting reviews for menu items vs dining halls
router.delete("/items/:itemId/reviews/:reviewId", requireAuth, (req, res, next) =>
	deleteReview(req.params.itemId, "itemId", req.params.reviewId, req, res, next)
);
router.delete("/halls/:hallId/reviews/:reviewId", requireAuth, (req, res, next) =>
	deleteReview(req.params.hallId, "hallId", req.params.reviewId, req, res, next)
);

// Return a list of all dining halls with basic info for the homepage and navigation.
router.get("/halls", async (req, res, next) => {
	try {
		const halls = await DiningHall.find().select("slug name shortName averageRating reviewCount totalReviewCount hours").lean();

		if (!halls.length) {
			return res.status(404).json({ message: "Dining halls not found." });
		}

		return res.json({
			halls: halls.map((hall) => ({
				slug: hall.slug,
				name: hall.name,
				shortName: hall.shortName,
				averageRating: hall.averageRating || 0,
				reviewCount: hall.reviewCount || 0,
				totalReviewCount: hall.totalReviewCount || 0,
				hours: hall.hours || {},
			})),
		});
	} catch (error) {
		return next(error);
	}
});

// Return a specific dining hall.
router.get("/halls/:hallSlug", async (req, res, next) => {
	try {
		const { hallSlug } = req.params;

		if (!hallSlug) {
			return res.status(400).json({ message: "Hall slug is required." });
		}

		const hall = await DiningHall.findOne({ slug: hallSlug }).select("slug name shortName averageRating reviewCount totalReviewCount hours").lean();

		if (!hall) {
			return res.status(404).json({ message: "Dining hall not found." });
		}

		return res.json({
			id: hall._id,
			slug: hall.slug,
			name: hall.name,
			shortName: hall.shortName,
			averageRating: hall.averageRating || 0,
			reviewCount: hall.reviewCount || 0,
			totalReviewCount: hall.totalReviewCount || 0,
			hours: hall.hours || {},
		});
	} catch (error) {
		return next(error);
	}
});

export default router;


