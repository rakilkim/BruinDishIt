import User from "../models/User.js";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import crypto from "crypto";
import r2 from "../services/r2.js";


export const updateUsername = async (req, res) => {
  try {
    const { username } = req.body;
    const userId = req.user.id; // Assumes auth middleware provides this. The req should have the user object who is making this request

    if (!username || typeof username !== "string") {
      return res.status(400).json({ error: "A valid username is required." });
    }

    const trimmedUsername = username.trim();

    // Check if the username is already taken by another user
    const existingUser = await User.findOne({ username: trimmedUsername });

    if (existingUser && existingUser._id.toString() !== userId) {
      return res.status(409).json({ error: "Username is already taken." });
    }

    // Update the user
    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { username: trimmedUsername },
      { returnDocument: "after", runValidators: true }
    );

    if (!updatedUser) {
      return res.status(404).json({ error: "User not found." });
    }

    res.status(200).json({
      message: "Username updated successfully.",
      user: { username: updatedUser.username },
    });
  } catch (error) {
    res.status(500).json({ error: error.message || "Internal server error." });
  }
};

const uploadImage = async (file) => {
  if (!file) {
    throw new Error("No file provided.");
  }

  // Generate a unique filename using UUID and preserve the original file extension
  const ext = file.originalname.split(".").pop();
  const key = `ProfilePics/${crypto.randomUUID()}.${ext}`;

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

export const updateProfilePic = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file provided." });
  }
  try {
    const userId = req.user.id; //Same as above, the req should store the user document that is doing this action

    // Fetch the old user first to check if the user exists and get the old profile image URL
    const oldUser = await User.findById(userId);
    if (!oldUser) {
      return res.status(404).json({ message: "User not found." });
    }
    const oldImageUrl = oldUser.profileImageURL;

    const { url: newImageURL, key: newImageKey } = await uploadImage(req.file);

    let updatedUser;
    try {
      // Update the document in MongoDB
      updatedUser = await User.findByIdAndUpdate(
        userId,
        { profileImageURL: newImageURL },
        { returnDocument: "after", runValidators: true }
      );
    } catch (dbError) {
      try {
        // Delete the newly uploaded image from R2 if MongoDB update throws an error
        await deleteImage(newImageKey);
      } catch (cleanupError) {
        console.error("Failed to delete newly uploaded image:", cleanupError);
      }
      throw dbError;
    }
    // Delete the newly uploaded image from R2 if MongoDB update returns null
    if (!updatedUser) {
      try {
        await deleteImage(newImageKey);
      } catch (cleanupError) {
        console.error("Failed to delete newly uploaded image:", cleanupError);
      }
      return res.status(404).json({ error: "User not found." });
    }

    // Delete the old profile image from R2 if it exists and a new one is being uploaded
    if (oldImageUrl && newImageURL !== oldImageUrl) {
      try {
        const key = oldImageUrl.replace(`${process.env.R2_PUBLIC_URL}/`, "");
        await deleteImage(key);
      } catch (cleanupError) {
        console.error("Failed to delete old profile image:", cleanupError);
      }
    }

    res.status(200).json({
      message: "Profile details updated successfully.",
      user: {
        profileImageURL: updatedUser.profileImageURL,
      },
    });
  } catch (error) {
    console.error("Error updating profile picture:", error);
    return res.status(500).json({ error: "Error updating profile picture." });
  }
};

