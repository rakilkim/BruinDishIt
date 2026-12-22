import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import User from "../models/User.js";
import Review from "../models/Review.js";
import r2 from "../services/r2.js";

export const deleteAccount = async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({ error: "User not found." });
    }

    await Review.deleteMany({ userId });
    await User.deleteOne({ _id: userId });

    if (user.profileImageURL) {
      const key = user.profileImageURL.replace(`${process.env.R2_PUBLIC_URL}/`, "");

      try {
        await r2.send(new DeleteObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: key,
        }));
      } catch (imageError) {
        console.error("Account deleted, but profile image cleanup failed:", imageError);
      }
    }

    return res.status(200).json({ message: "Account deleted successfully." });
  } catch (error) {
    return res.status(500).json({ error: error.message || "Internal server error." });
  }
};