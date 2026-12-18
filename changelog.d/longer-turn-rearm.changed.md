- A resident's turn that ends on a transient failure, such as a lost network, is
  sent again every 2 minutes for 20 minutes, every 10 until three hours, and every
  hour until twelve, instead of after 2, 8 and 32 minutes. A new message still
  starts a try at once.
